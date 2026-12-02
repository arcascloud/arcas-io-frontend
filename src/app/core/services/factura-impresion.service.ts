import { Injectable, inject } from '@angular/core';
import { firstValueFrom, catchError, of } from 'rxjs';
import { ApiService } from './api.service';
import { AuthService } from './auth.service';
import { EmpresasService } from './empresas.service';
import { ParametroUnificadoService } from './parametro-unificado.service';
import { MODULO_IDS } from '../models/parametro-unificado.model';
import { numeroALetras } from '../utils/numeros-a-letras';
import { COURIER_OBLIQUE_AFM, COURIER_BOLD_OBLIQUE_AFM } from '../utils/courier-afm';

// ===========================================================================
// Impresión de facturas — FORMATO PARAMETRIZABLE (100% PDF)
//   El formato (TICKET / CARTA) se resuelve desde `timpresoras.formato` vía
//   GET /companies/impresoras. Ambos formatos se generan con pdfMake:
//     TICKET → PDF de 80mm (bobina térmica, tipografía monoespaciada)
//     CARTA  → PDF tamaño LETTER
//   Imprimir / Descargar / Compartir comparten el mismo motor: no hay
//   tamaños de hoja quemados en los componentes. Agregar un nuevo formato
//   = agregar un caso aquí.
// ===========================================================================

/** Formatos soportados (deben coincidir con el enum de timpresoras.formato) */
export type FormatoImpresion = 'TICKET' | 'CARTA';

/** Formato usado cuando la empresa no tiene impresoras configuradas */
const FORMATO_DEFAULT: FormatoImpresion = 'CARTA';

/** Ancho de la bobina térmica en mm (solo aplica al formato TICKET) */
const ANCHO_TICKET_MM = 80;

/** 1 mm = 2.834645669 puntos PDF */
const MM_A_PT = 2.834645669;

/** Margen lateral del ticket en puntos (2mm) */
const MARGEN_TICKET_PT = 5.67;

/** Desglose fiscal por tasa que devuelve GET /facturas/:id/ticket */
export interface FacturaImpuestos {
  exonerado?: number;
  excento?: number;
  gravado15?: number;
  gravado18?: number;
  isv15?: number;
  isv18?: number;
}

/** Datos necesarios para imprimir (salen de GET /facturacion/facturas/:id/ticket) */
export interface FacturaImpresionData {
  factura: any;
  detalles: any[];
  pagos: any[];
  empresa: any;
  correlativo?: any | null;
  impuestos?: FacturaImpuestos | null;
  /** Cajero que emitió la factura (tusuarios) y terminal/TPV (tusuarios_caja.id) */
  cajero?: { usuario?: string; nombre?: string; apellidos?: string } | null;
  tpv?: number | string | null;
  /** Sucursal de la factura (tsucursal) */
  sucursal?: { descripcion?: string; direccion?: string; telefono1?: string; telefono2?: string } | null;
}

/** Montos de una línea de planilla (plepladet) para el recibo de pago */
export interface ReciboPlanillaMontos {
  sueldobruto: number;
  /** Egresos (se imprimen en negativo) */
  ihss: number;
  rap: number;
  rtf: number;
  /** Impuesto Vecinal (importe_drvc, columna propia desde 20/10/2026) */
  vecinal: number;
  otras: number;
  /** Ingresos (se imprimen en positivo) */
  comisiones: number;
  horasExtras: number;
  bonos: number;
  /** Neto a pagar (sueldoneto de la línea, cálculo del backend) */
  neto: number;
}

/** Datos del recibo de pago de UNA línea de planilla (imprimirReciboPlanilla) */
export interface ReciboPlanillaData {
  /** Período legible (ej: "Octubre 2026") */
  periodo: string;
  /** Nro/Id de la planilla (cabecera), si ya está guardada */
  nroplanilla?: number | null;
  /** Empleado (plempleados) */
  empleado: { nombre: string };
  /** Montos de la línea */
  montos: ReciboPlanillaMontos;
  /** Fecha de emisión (por defecto: hoy) */
  fecha?: string | Date;
}

@Injectable({ providedIn: 'root' })
export class FacturaImpresionService {
  private api = inject(ApiService);
  private auth = inject(AuthService);
  private empresas = inject(EmpresasService);
  private parametros = inject(ParametroUnificadoService);

  /** Cache del catálogo de formas de pago (etiquetas de pagos) */
  private formasPago: Promise<{ label: string; value: number }[]> | null = null;

  /** Cache de la inicialización de pdfmake (fuentes Roboto + Courier) — se hace una sola vez */
  private pdfMakeInit: Promise<any> | null = null;
  /** Catálogo ya resuelto (para uso síncrono al construir el PDF) */
  private formasPagoList: { label: string; value: number }[] = [];

  // =========================================================================
  // RESOLUCIÓN DEL FORMATO
  // =========================================================================

  /**
   * Resuelve el formato de impresión desde `timpresoras.formato`.
   * Prioridad: impresora de la sucursal del documento → primera de la
   * empresa → FORMATO_DEFAULT (nunca lanza error: imprimir no debe fallar
   * por un problema de configuración, se cae al formato por defecto).
   */
  async getFormatoImpresion(idsucursal?: number): Promise<FormatoImpresion> {
    try {
      const empresaId = this.auth.currentUser()?.empresaId;
      if (!empresaId) return FORMATO_DEFAULT;
      const lista = await firstValueFrom(this.empresas.getAllImpresoras(empresaId));
      if (!Array.isArray(lista) || lista.length === 0) return FORMATO_DEFAULT;
      const suc = idsucursal ?? this.auth.currentUser()?.idsucursal;
      const imp = lista.find((i) => i.Idsucursal === suc) ?? lista[0];
      return imp?.formato === 'TICKET' ? 'TICKET' : 'CARTA';
    } catch {
      return FORMATO_DEFAULT;
    }
  }

  // =========================================================================
  // ACCIONES (todas respetan el formato parametrizado)
  // =========================================================================

  /**
   * Imprime la factura en el formato configurado en `timpresoras`.
   * Nota (pdfmake 0.3): `.print()` NO abre el diálogo de impresión del
   * navegador — solo marca OpenAction en el PDF y muestra una pestaña con el
   * blob. Para conservar el `window.print()` de antes se genera el blob y se
   * imprime desde un iframe oculto (patrón estándar en Chrome/Edge/Firefox).
   */
  async imprimir(data: FacturaImpresionData, idsucursal?: number): Promise<void> {
    const doc = await this.buildPdf(data, idsucursal);
    const pdfMake = await this.cargarPdfMake();
    const blob: Blob = await pdfMake.createPdf(doc).getBlob();
    this.imprimirBlobEnIframe(blob);
  }

  /** Descarga la factura como PDF en el formato configurado */
  async descargar(data: FacturaImpresionData, nombre?: string): Promise<void> {
    const doc = await this.buildPdf(data);
    const pdfMake = await this.cargarPdfMake();
    const id = data?.factura?.nrofactura ?? data?.factura?.facturaId;
    pdfMake.createPdf(doc).download(nombre || `factura-${id}.pdf`);
  }

  /** Devuelve el blob del PDF en el formato configurado (para compartir / adjuntar) */
  async getBlob(data: FacturaImpresionData): Promise<Blob> {
    const doc = await this.buildPdf(data);
    const pdfMake = await this.cargarPdfMake();
    // pdfmake 0.3: getBlob() devuelve una Promesa (el estilo callback de 0.2 ya no aplica)
    return pdfMake.createPdf(doc).getBlob();
  }

  /**
   * Abre el diálogo de impresión del navegador con un PDF en blob.
   * Monta un iframe de 0×0 con el PDF y llama a `print()` en su contenido:
   * es la forma confiable de disparar la impresión sin abrir pestañas
   * visibles. Si `print()` falla, se respalda abriendo el PDF en pestaña.
   */
  imprimirBlobEnIframe(blob: Blob): void {
    const url = URL.createObjectURL(blob);
    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('tabindex', '-1');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    iframe.src = url;
    document.body.appendChild(iframe);

    let limpio = false;
    const limpiar = () => {
      if (limpio) return;
      limpio = true;
      URL.revokeObjectURL(url);
      iframe.remove();
    };

    iframe.addEventListener('load', () => {
      // El visor PDF del navegador necesita un instante antes de aceptar print()
      setTimeout(() => {
        try {
          iframe.contentWindow?.addEventListener('afterprint', limpiar, { once: true });
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
        } catch {
          // Respaldo: abrir el PDF en pestaña para impresión manual
          try {
            window.open(url, '_blank');
          } catch {
            /* popup bloqueado: se limpia igual en el respaldo inferior */
          }
          setTimeout(limpiar, 60000);
        }
      }, 300);
    });

    // afterprint llega en la ventana principal o en la del iframe (varía según navegador)
    window.addEventListener('afterprint', limpiar, { once: true });
    // Respaldo por si afterprint nunca llega (5 min: el diálogo ya cerró)
    setTimeout(limpiar, 300000);
  }

  /**
   * ¿Imprimir los datos de la sucursal en el documento?
   * Parámetro `imprime_labels_sucursal` (módulo Facturación, ttipoparametros):
   *   'N' → NO imprime ningún dato de la sucursal (nombre, bloque Sucursal,
   *         teléfono móvil de la sucursal).
   *   'S' o ausente → imprime (comportamiento histórico).
   * Sin cache: cada impresión lee el valor vigente para reflejar cambios al instante.
   */
  private async imprimeDatosSucursal(): Promise<boolean> {
    try {
      const valor = await firstValueFrom(
        this.parametros.getValor(MODULO_IDS.FACTURACION, 'imprime_labels_sucursal', 'S'),
      );
      return valor !== 'N';
    } catch {
      return true; // Error leyendo el parámetro → imprime por defecto
    }
  }

  /**
   * Construye el PDF según el formato parametrizado.
   * Precarga el catálogo de formas de pago (etiquetas en los pagos) y
   * resuelve el parámetro de impresión de datos de sucursal.
   */
  private async buildPdf(data: FacturaImpresionData, idsucursal?: number): Promise<any> {
    const suc = idsucursal ?? data?.factura?.Idsucursal;
    const formato = await this.getFormatoImpresion(suc);
    this.formasPagoList = await this.cargarFormasPago();
    const imprimeSucursal = await this.imprimeDatosSucursal();
    return formato === 'TICKET' ? this.buildTicketPdf(data, imprimeSucursal) : this.buildCartaPdf(data);
  }

  // =========================================================================
  // FORMATO TICKET — PDF de 80mm (bobina térmica)
  // =========================================================================

  private buildTicketPdf(data: FacturaImpresionData, imprimeSucursal = true): any {
    const f = data?.factura;
    const dets = data?.detalles ?? [];
    const emp = data?.empresa ?? {};
    const pagos = data?.pagos ?? [];
    const corr = data?.correlativo ?? null;

    const ancho = Math.round(ANCHO_TICKET_MM * MM_A_PT * 100) / 100; // 226.77pt
    const anchoUtil = Math.round((ancho - 2 * MARGEN_TICKET_PT) * 100) / 100; // ~215pt

    // Número de factura con prefijo del rango: 000-001-01-00120004
    const nroBase = String(f?.nrofactura ?? '').padStart(8, '0');
    let nroFmt = nroBase;
    if (corr?.rangoDesde) {
      const partes = corr.rangoDesde.split('-');
      if (partes.length > 1) nroFmt = partes.slice(0, -1).join('-') + '-' + nroBase;
    }

    const fecha = f?.fecharegistro
      ? new Date(f.fecharegistro).toLocaleDateString('es-HN', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : '-';
    const hora = f?.fecharegistro
      ? new Date(f.fecharegistro).toLocaleTimeString('es-HN', { hour: '2-digit', minute: '2-digit' })
      : '-';
    const condicion = f?.tipofactura === 'C' ? 'CRÉDITO' : 'CONTADO';

    // ----- Encabezado empresa -----
    const suc = data?.sucursal ?? {};

    // Teléfonos del encabezado: "Mobil: <suc.telefono1>, Telefonos: <empresa>"
    // (el móvil es dato de la sucursal → solo si imprime_labels_sucursal !== 'N')
    const telParts: string[] = [];
    if (imprimeSucursal && suc.telefono1) telParts.push('Mobil: ' + suc.telefono1);
    if (emp.telefono) telParts.push('Telefonos: ' + emp.telefono);
    const lineaTelefonos = telParts.join(', ');

    const content: any[] = [
      { text: emp.nombre || 'EMPRESA', bold: true, fontSize: 12, alignment: 'center', margin: [0, 0, 0, 2] },
      // Nombre de la sucursal centrado (solo si el parámetro lo permite)
      ...(imprimeSucursal && suc.descripcion ? [{ text: suc.descripcion, fontSize: 9, alignment: 'center', margin: [0, 0, 0, 1] }] : []),
      ...(emp.rtn ? [{ text: 'RTN: ' + emp.rtn, bold: true, fontSize: 7.5, alignment: 'center' }] : []),
      ...(emp.direccion ? [{ text: emp.direccion, fontSize: 7.5, alignment: 'center' }] : []),
      ...(lineaTelefonos ? [{ text: lineaTelefonos, fontSize: 7.5, alignment: 'center' }] : []),
      // Atención al cliente (nuevo) — tempresasdet tipo CORREO
      ...(emp.correo ? [{ text: 'Atención al cliente: ' + emp.correo, fontSize: 7.5, alignment: 'center' }] : []),
      this.sepTicket(anchoUtil),
      // Bloque Sucursal: descripción / dirección / teléfonos (solo si el parámetro lo permite)
      ...(imprimeSucursal && data?.sucursal != null
        ? [
            { text: 'Sucursal', bold: true, fontSize: 7.5, alignment: 'center', margin: [0, 1, 0, 1] },
            ...(suc.descripcion ? [{ text: suc.descripcion, fontSize: 7.5, alignment: 'center' }] : []),
            ...(suc.direccion ? [{ text: suc.direccion, fontSize: 7.5, alignment: 'center' }] : []),
            ...([suc.telefono1, suc.telefono2].filter(Boolean).length
              ? [{ text: [suc.telefono1, suc.telefono2].filter(Boolean).join(', '), fontSize: 7.5, alignment: 'center' }]
              : []),
          ]
        : []),
      this.sepTicket(anchoUtil),
    ];

    // ----- Datos de la factura -----
    content.push(
      this.filaTicket('FACTURA No.:', nroFmt, true, 9),
      this.filaTicket('Fecha Emi..:', `${fecha}  Hora Emi: ${hora}`),
      this.filaTicket('Cliente:', String(f?.nombrecliente || 'N/A').substring(0, 30)),
      this.filaTicket('Condición:', condicion),
      this.filaTicket('RTN Cliente:', f?.rtn_cliente ? String(f.rtn_cliente) : ''),
      ...(f?.direccion ? [this.filaTicket('Dir:', String(f.direccion).substring(0, 30))] : []),
      this.sepTicket(anchoUtil),
    );

    // ----- Código CAI / Fecha límite / Rango autorizado -----
    if (corr) {
      const fechaLimiteFmt = corr.fechaLimite
        ? new Date(corr.fechaLimite).toLocaleDateString('es-HN', { day: '2-digit', month: '2-digit', year: 'numeric' })
        : '';
      content.push(
        { text: 'Código CAI', bold: true, fontSize: 6.5, alignment: 'center', margin: [0, 2, 0, 0] },
        { text: corr.cai || '', fontSize: 6.5, alignment: 'center', characterSpacing: 0.5 },
        ...(fechaLimiteFmt
          ? [{ text: 'Fecha límite de emisión:  ' + fechaLimiteFmt, fontSize: 6.5, alignment: 'center', margin: [0, 1, 0, 0] }]
          : []),
        { text: 'Rango autorizado', bold: true, fontSize: 6.5, alignment: 'center', margin: [0, 2, 0, 0] },
        { text: `del ${corr.rangoDesde} al ${corr.rangoHasta}`, fontSize: 6.5, alignment: 'center' },
        this.sepTicket(anchoUtil),
      );
    }

    // ----- Cajero / TPV (tusuarios nombre+apellidos + tusuarios_caja.id = terminal) -----
    const nombreCajero = [data?.cajero?.nombre, data?.cajero?.apellidos].filter(Boolean).join(' ').trim();
    const tpvTxt = data?.tpv != null && data?.tpv !== '' ? String(data.tpv) : '';
    if (nombreCajero || tpvTxt) {
      content.push(
        ...(nombreCajero ? [{ text: 'Cajero: ' + nombreCajero, fontSize: 7.5, margin: [0, 1, 0, 1] }] : []),
        ...(tpvTxt ? [{ text: '   TPV: #' + tpvTxt, fontSize: 7.5, margin: [0, 1, 0, 1] }] : []),
        this.sepTicket(anchoUtil),
      );
    }

    // ----- Detalle de artículos -----
    const body: any[] = [
      [
        { text: 'ARTÍCULO', bold: true, fontSize: 7 },
        { text: 'CANT × P.U.', bold: true, fontSize: 7, alignment: 'right' },
        { text: 'TOTAL', bold: true, fontSize: 7, alignment: 'right' },
      ],
      ...dets.map((d: any) => {
        const cant = Number(d.cantidad);
        const precio = Number(d.precioventa);
        const tot = Number(d.subTotal) || cant * precio;
        const pDesc = Number(d.p_descuento) || 0;
        const desc = d.descripcion || `#${d.productoId}`;
        const cod = d.codbarra ? ` (${d.codbarra})` : '';
        return [
          { text: [
            { text: desc + cod + '\n', fontSize: 7.5 },
            ...(pDesc > 0 ? [{ text: `Desc: -${Number(pDesc.toFixed(0))}%`, fontSize: 6.5, color: '#555555' }] : []),
          ] },
          { text: `${cant} × ${this.formatNum(precio)}`, fontSize: 7.5, alignment: 'right' },
          { text: this.formatNum(tot), fontSize: 7.5, alignment: 'right' },
        ];
      }),
    ];
    content.push(
      { table: { widths: ['*', 58, 52], body }, layout: 'noBorders', margin: [0, 2, 0, 2] },
      this.sepTicket(anchoUtil),
    );

    // ----- Totales (desglose fiscal por tasa) -----
    const subtotal = Number(f?.subTotal) || 0;
    const descuento = Number(f?.descuento) || 0;
    const subtotalBruto = Math.round((subtotal + descuento) * 100) / 100;
    const total = Number(f?.total) || 0;
    const imp = this.desgloseFiscal(f, data);
    const efectivoPagos = pagos.reduce((s: number, p: any) => s + (Number(p.importe_efectivo) || 0), 0);
    const efectivo = Number(f?.efectivo_recibido) || efectivoPagos;
    const cambio = Number(f?.importe_cambio) || 0;
    const letras = this.totalEnLetras(total);

    content.push(
      this.filaTicket('Subtotal:', 'L ' + this.formatNum(subtotalBruto)),
      this.filaTicket('-Rebajas y Descuentos:', 'L ' + this.formatNum(descuento)),
      this.filaTicket('Subtotal Venta:', 'L ' + this.formatNum(subtotal)),
      this.sepTicket(anchoUtil),
      this.filaTicket('Importe Exonerado:'.padStart(22, ' '), this.valorTicket(imp.exonerado)),
      this.filaTicket('Importe Excento:'.padStart(22, ' '), this.valorTicket(imp.excento)),
      this.filaTicket('Importe Gravado 15%.:'.padStart(22, ' '), this.valorTicket(imp.gravado15)),
      this.filaTicket('Importe Gravado 18%.:'.padStart(22, ' '), this.valorTicket(imp.gravado18)),
      this.filaTicket('ISV (15%)..:'.padStart(22, ' '), this.valorTicket(imp.isv15)),
      this.filaTicket('ISV (18%)..:'.padStart(22, ' '), this.valorTicket(imp.isv18)),
      this.sepTicket(anchoUtil),
      this.filaTicket('Total a pagar..:'.padStart(22, ' '), this.valorTicket(total), true, 10),
      this.sepTicket(anchoUtil),
    );

    // ----- Pagos (otros medios: tarjeta, transferencia, etc.) -----
    const otrosPagos = pagos.filter((p: any) => Number(p.importe_otros) > 0);
    if (otrosPagos.length > 0) {
      content.push({ text: 'PAGOS', bold: true, fontSize: 7, margin: [0, 2, 0, 0] });
      for (const p of otrosPagos) {
        let desc = this.etiquetaFormaPago(p.formapagoId);
        if (desc.toLowerCase().includes('tarjeta') && p.nrotarjeta) {
          desc += ' ****' + String(p.nrotarjeta).slice(-4);
        }
        if (p.nroautorizacion) desc += ' Aut: ' + p.nroautorizacion;
        content.push(this.filaTicket(desc, this.formatNum(Number(p.importe_otros) || 0)));
      }
      content.push(this.sepTicket(anchoUtil));
    }

    // ----- Efectivo / tarjeta y cambio -----
    const resumenPago = this.resumenPagoTicket(pagos, f);
    const etiquetaPago = resumenPago.etiqueta.replace(/:$/, '..:').padStart(22, ' ');
    content.push(
      this.filaTicket(etiquetaPago, this.valorTicket(resumenPago.monto, false)),
      ...(resumenPago.hayEfectivo
        ? [this.filaTicket('Cambio..:'.padStart(22, ' '), this.valorTicket(resumenPago.cambio, false))]
        : []),
      { text: 'Total en Letras:', fontSize: 7, margin: [0, 5, 0, 1] },
      { text: letras, bold: true, fontSize: 7.5, margin: [0, 0, 0, 2] },
    );

    // ----- Constancias: siempre 3 líneas (OCE/CEA/SAG); número si coincide, FNE en blanco -----
    const constancias = this.constanciasDe(f);

    // ----- Pie legal -----
    content.push(
      { text: 'Original: OBLIGADO TRIBUTARIO', fontSize: 6.5, alignment: 'center', color: '#555555' },
      { text: 'Copia al contribuyente emisor', fontSize: 6.5, alignment: 'center', color: '#555555' },
      ...constancias.flatMap((c) => [
        { text: c.titulo, fontSize: 7, margin: [0, 4, 0, 1] },
        { text: c.numero || ' ', fontSize: 7, margin: [0, 0, 0, 1] },
        this.sepTicket(anchoUtil),
      ]),
      { text: '¡Gracias por su compra!', fontSize: 7, alignment: 'center', bold: true, margin: [0, 3, 0, 0] },
      ...(emp.mensajeDevolucion ? [{ text: emp.mensajeDevolucion, fontSize: 6.5, alignment: 'center', color: '#555555' }] : []),
      ...(emp.mensajeFactura ? [{ text: emp.mensajeFactura, fontSize: 6.5, alignment: 'center', color: '#555555' }] : []),
    );

    const extrasTicket = (nombreCajero || tpvTxt ? 26 : 0) + constancias.length * 30;
    const letrasLineas = 2 + Math.ceil(letras.length / 44);
    return {
      pageSize: { width: ancho, height: this.alturaTicketPdf(dets.length, otrosPagos.length, !!corr, letrasLineas, extrasTicket) },
      pageMargins: [MARGEN_TICKET_PT, MARGEN_TICKET_PT, MARGEN_TICKET_PT, MARGEN_TICKET_PT],
      content,
      defaultStyle: { font: 'Courier', fontSize: 8 },
    };
  }

  /**
   * Altura estimada del ticket en puntos (el PDF es de una sola página;
   * se calcula para que la bobina no sobre ni falte).
   * Base: encabezado + datos + totales (14 líneas) + efectivo/cambio + pie legal.
   * `extras`: bloque Cajero/TPV + bloques de constancia.
   */
  private alturaTicketPdf(items: number, pagos: number, corr: boolean, letrasLineas: number, extras = 0): number {
    let alto = 426;
    if (corr) alto += 62;
    alto += extras;
    alto += items * 26;
    alto += pagos * 11;
    alto += letrasLineas * 11; // "Total en Letras" + texto (con salto de línea)
    return Math.max(420, Math.ceil(alto));
  }

  /**
   * Bloques de constancia: SIEMPRE imprime las 3 líneas (OCE, CEA, SAG).
   * Solo se llena el número cuando `tipoconstancia` coincide con la línea;
   * en FNE (factura no exenta) las 3 quedan en blanco para llenar manual.
   */
  private constanciasDe(f: any): { titulo: string; numero: string }[] {
    const lineas: { tipo: string; titulo: string }[] = [
      { tipo: 'OCE', titulo: '# Correlativo orden de compra excenta' },
      { tipo: 'CEA', titulo: '# Correlativo constancia registro exonerado' },
      { tipo: 'SAG', titulo: '# Identifacion registro de SAG' },
    ];
    const tipo = String(f?.tipoconstancia || '').toUpperCase();
    const nro = String(f?.nroconstancia || '').trim();
    return lineas.map((l) => ({ titulo: l.titulo, numero: l.tipo === tipo ? nro : '' }));
  }

  /**
   * Desglose fiscal por tasa. Viene del backend (GET /facturas/:id/ticket →
   * `impuestos`). Si es una respuesta legacy sin `isv15/isv18`, los valores
   * `gravado*` son ISV y se convierten a base para no perder el desglose.
   */
  private desgloseFiscal(f: any, data: FacturaImpresionData): FacturaImpuestos {
    const imp = data?.impuestos;
    if (imp && (imp.gravado15 != null || imp.gravado18 != null)) {
      const g15 = Number(imp.gravado15) || 0;
      const g18 = Number(imp.gravado18) || 0;
      const legacy = imp.isv15 == null && imp.isv18 == null;
      const isv15 = legacy ? g15 : (Number(imp.isv15) || 0);
      const isv18 = legacy ? g18 : (Number(imp.isv18) || 0);
      return {
        exonerado: Number(imp.exonerado) || 0,
        excento: Number(imp.excento) || 0,
        gravado15: legacy ? Math.round((isv15 / 0.15) * 100) / 100 : g15,
        gravado18: legacy ? Math.round((isv18 / 0.18) * 100) / 100 : g18,
        isv15,
        isv18,
      };
    }
    return { exonerado: 0, excento: 0, gravado15: 0, gravado18: 0, isv15: Number(f?.impuesto) || 0, isv18: 0 };
  }

  /**
   * Total en letras formato ticket: "CINCUENTA Y NUEVE MIL OCHOCIENTOS CON 00/100"
   * (usa el utilitario compartido y le quita la palabra LEMPIRAS / agrega CON).
   */
  private totalEnLetras(valor: number): string {
    const base = numeroALetras(valor).replace(/\s*LEMPIRAS$/i, '').trim();
    if (/\d{2}\/100$/.test(base)) return base.replace(/(\d{2}\/100)$/, 'CON $1');
    return base + ' CON 00/100';
  }

  /** Fila etiqueta/valor del ticket (monoespaciada, valor a la derecha) */
  private filaTicket(izq: string, der: string, bold = false, size = 8): any {
    return {
      columns: [
        { text: izq, width: '*' },
        { text: der, width: 'auto', alignment: 'right' },
      ],
      bold,
      fontSize: size,
      margin: [0, 1, 0, 1],
    };
  }

  private valorTicket(valor: number, conL = true): string {
    const numero = (Number(valor) || 0).toFixed(2).padStart(6, ' ');
    return (conL ? 'L ' : '') + numero;
  }

  /** Separador punteado del ticket (dashed) */
  private sepTicket(ancho: number): any {
    return {
      canvas: [{ type: 'line', x1: 0, y1: 0, x2: ancho, y2: 0, lineWidth: 0.5, lineColor: '#000000', dashPattern: [2, 2] }],
      margin: [0, 3, 0, 3],
    };
  }

  // =========================================================================
  // FORMATO CARTA — PDF pdfMake (LETTER)
  // =========================================================================

  private buildCartaPdf(data: FacturaImpresionData): any {
    const f = data?.factura;
    const dets = data?.detalles ?? [];
    const emp = data?.empresa ?? {};
    const pagos = data?.pagos ?? [];
    const corr = data?.correlativo ?? null;
    const nombreCajero = [data?.cajero?.nombre, data?.cajero?.apellidos].filter(Boolean).join(' ').trim();
    const tpvTxt = data?.tpv != null && data?.tpv !== '' ? String(data.tpv) : '';

    // Totales / desglose fiscal (mismo bloque que el formato TICKET)
    const subtotal = Number(f?.subTotal) || 0;
    const descuento = Number(f?.descuento) || 0;
    const subtotalBruto = Math.round((subtotal + descuento) * 100) / 100;
    const total = Number(f?.total) || 0;
    const imp = this.desgloseFiscal(f, data);
    const efectivoPagos = pagos.reduce((s: number, p: any) => s + (Number(p.importe_efectivo) || 0), 0);
    const efectivo = Number(f?.efectivo_recibido) || efectivoPagos;
    const cambio = Number(f?.importe_cambio) || 0;
    const letras = this.totalEnLetras(total);
    const resumenPago = this.resumenPagoTicket(pagos, f);

    const detRows = dets.map((d: any, i: number) => {
      const pDesc = Number(d.p_descuento) || 0;
      return [
        '' + (i + 1),
        d.descripcion || d.codbarra || '',
        '' + Number(d.cantidad),
        'L ' + Number(d.precioventa).toFixed(2),
        pDesc > 0 ? '-' + pDesc.toFixed(0) + '%' : '0%',
        'L ' + Number(d.subTotal).toFixed(2),
      ];
    });

    // ----- Encabezado a 2 columnas: empresa (izq.) / datos del documento (der.) -----
    const estado = this.getEstadoLabel(f);
    const estadoColor = estado === 'Anulada' ? '#ef4444' : estado === 'Pagada' ? '#000000' : '#f59e0b';

    const filasEnc: any[][] = [
      [
        { text: emp.nombre || 'EMPRESA', bold: true, fontSize: 11 },
        { text: [
          { text: 'Factura: ', bold: true },
          { text: '#' + (f?.nrofactura || ''), bold: true },
          { text: '    ' + estado, bold: true, color: estadoColor },
        ] },
      ],
      [
        { text: emp.rtn ? 'RTN: ' + emp.rtn : '' },
        { text: [{ text: 'Fecha: ', bold: true }, this.fechaCorta(f?.fecharegistro)] },
      ],
      [
        { text: emp.direccion || '' },
        { text: [{ text: 'Hora: ', bold: true }, this.horaCorta(f?.fecharegistro)] },
      ],
      [
        { text: emp.telefono ? 'Telefonos: ' + emp.telefono : '' },
        { text: [{ text: 'Tipo: ', bold: true }, f?.tipofactura === 'C' ? 'Credito' : 'Contado'] },
      ],
    ];
    if (corr) {
      filasEnc.push(
        ['', { text: 'RANGO AUTORIZADO:', bold: true }],
        ['', `del ${corr.rangoDesde} al ${corr.rangoHasta}`],
        ['', { text: [{ text: 'CAI: ', bold: true }, corr.cai || '-'] }],
      );
    }
    if (nombreCajero || tpvTxt) {
      filasEnc.push([
        '',
        { text: [
          { text: 'Cajero: ', bold: true },
          nombreCajero + (tpvTxt ? '   TPV: #' + tpvTxt : ''),
        ] },
      ]);
    }

    return {
      pageSize: 'LETTER',
      pageMargins: [40, 60, 40, 60],
      content: [
        {
          table: { widths: ['*', '*'], body: filasEnc },
          layout: 'noBorders',
          margin: [0, 0, 0, 4],
        },
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1, lineColor: '#e2e8f0' }] },
        { text: '\n' },
        { columns: [
          { text: [
            { text: 'CLIENTE\n', bold: true, fontSize: 10 },
            f?.nombrecliente || 'Sin cliente', '\n',
            f?.direccion || '',
          ], width: '*' },
          { text: [
            { text: 'DIRECCION DE ENTREGA\n', bold: true, fontSize: 10 },
            f?.direccion || 'N/A',
          ], width: '*' },
        ] },
        { text: '\n' },
        {
          table: {
            headerRows: 1,
            widths: [30, '*', 50, 70, 50, 70],
            body: [
              [
                { text: '#', style: 'tableHeader' },
                { text: 'Producto', style: 'tableHeader' },
                { text: 'Cant.', style: 'tableHeader', alignment: 'right' },
                { text: 'Precio', style: 'tableHeader', alignment: 'right' },
                { text: 'Desc.', style: 'tableHeader', alignment: 'right' },
                { text: 'Subtotal', style: 'tableHeader', alignment: 'right' },
              ],
              ...detRows,
            ],
          },
          // Sin relleno en el header: solo línea negra arriba y abajo,
          // líneas ligeras entre las filas del cuerpo.
          layout: {
            hLineWidth: (i: number) => (i === 0 || i === 1 ? 1 : 0.5),
            hLineColor: (i: number) => (i === 0 || i === 1 ? '#000000' : '#e2e8f0'),
            vLineWidth: () => 0,
          },
        },
        { text: '\n' },
        {
          alignment: 'right',
          columns: [
            { width: '*', text: '' },
            { width: 250, text: [
              { text: 'Subtotal: ', bold: true }, 'L ' + subtotalBruto.toFixed(2),
              '\n', { text: '-Rebajas y Descuentos: ', bold: true }, 'L ' + descuento.toFixed(2),
              '\n', { text: 'Subtotal Venta: ', bold: true }, 'L ' + subtotal.toFixed(2),
              '\n', { text: 'Importe Exonerado: ', bold: true }, 'L ' + imp.exonerado.toFixed(2),
              '\n', { text: 'Importe Excento: ', bold: true }, 'L ' + imp.excento.toFixed(2),
              '\n', { text: 'Importe Gravado 15%: ', bold: true }, 'L ' + imp.gravado15.toFixed(2),
              '\n', { text: '          ISV (15%): ', bold: true }, 'L ' + imp.isv15.toFixed(2),
              '\n', { text: 'Importe Gravado 18%: ', bold: true }, 'L ' + imp.gravado18.toFixed(2),
              '\n', { text: '          ISV (18%): ', bold: true }, 'L ' + imp.isv18.toFixed(2),
              '\n', { text: 'Total a pagar: ', bold: true, fontSize: 14 }, { text: 'L ' + total.toFixed(2), bold: true, fontSize: 14, color: '#000000' },
            ] },
          ],
        },
        { text: '\n' },
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1, lineColor: '#e2e8f0' }] },
        { text: '\n' },
        { text: 'PAGOS', bold: true, fontSize: 10 },
        ...pagos.map((p: any) => ({
          text: this.etiquetaFormaPago(p.formapagoId) + ': L ' +
            (Number(p.importe_otros) > 0 ? Number(p.importe_otros).toFixed(2) : Number(p.importe_efectivo ?? 0).toFixed(2)),
          fontSize: 9,
        })),
        { text: resumenPago.etiqueta + ' L ' + resumenPago.monto.toFixed(2) +
          (resumenPago.hayEfectivo ? '    Cambio: L ' + resumenPago.cambio.toFixed(2) : ''), fontSize: 9 },
        { text: '\n' },
        { text: [
          { text: 'Total en Letras: ', bold: true },
          letras,
        ], fontSize: 9 },
        ...this.constanciasDe(f).flatMap((c) => [
          { text: c.titulo, bold: true, fontSize: 9, alignment: 'center', margin: [0, 8, 0, 2] },
          { text: c.numero || ' ', fontSize: 9, alignment: 'center' },
          { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 0.5, lineColor: '#e2e8f0' }], margin: [0, 4, 0, 4] },
        ]),
        { text: 'Original: OBLIGADO TRIBUTARIO    Copia al contribuyente emisor', fontSize: 8, alignment: 'center', color: '#64748b', margin: [0, 6, 0, 0] },
        { text: '\u00a1Gracias por su compra!', bold: true, fontSize: 11, alignment: 'center' },
        { text: emp.mensajeDevolucion || '', alignment: 'center', fontSize: 8, italics: true, color: '#64748b' },
        { text: emp.mensajeFactura || '', alignment: 'center', fontSize: 8, italics: true, color: '#64748b' },
      ],
      styles: {
        header: { fontSize: 18, bold: true },
        tableHeader: { bold: true, fontSize: 9, color: '#000000' },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  // =========================================================================
  // PEDIDO (detalle / ticket) — reutiliza el mismo motor y formato parametrizado
  // =========================================================================

  /**
   * Imprime el detalle de un pedido (NO es factura fiscal) en el formato
   * configurado en `timpresoras` (TICKET 80mm / CARTA LETTER).
   * `detalles` debe venir ya enriquecido con `descripcion` (el backend de
   * pospeddet solo guarda codbarra); si no la trae, se usa codbarra.
   */
  async imprimirPedido(pedido: any, detalles: any[]): Promise<void> {
    const emp = await this.cargarEmpresaImpresion();
    const formato = await this.getFormatoImpresion();
    const doc = formato === 'TICKET' ? this.buildPedidoTicketPdf(pedido, detalles, emp) : this.buildPedidoCartaPdf(pedido, detalles, emp);
    const pdfMake = await this.cargarPdfMake();
    const blob: Blob = await pdfMake.createPdf(doc).getBlob();
    this.imprimirBlobEnIframe(blob);
  }

  /** Encabezado de empresa para impresión: nombre (tempresas) + datos fiscales/de contacto (tempresasdet). Cacheado. */
  private empresaImpresionCache: Promise<any> | null = null;

  private cargarEmpresaImpresion(): Promise<any> {
    if (!this.empresaImpresionCache) {
      const empresaId = this.auth.currentUser()?.empresaId;
      if (!empresaId) return Promise.resolve({ nombre: 'EMPRESA' });
      this.empresaImpresionCache = Promise.all([
        firstValueFrom(this.empresas.getOne(empresaId)),
        firstValueFrom(this.empresas.getAllDet(empresaId).pipe(catchError(() => of([])))),
      ])
        .then(([base, det]: any[]) => {
          const campo = (tipo: string): string =>
            (Array.isArray(det) ? det : []).find((d: any) => d.tipo === tipo && d.sn_activo !== 'N')?.descripcion || '';
          return {
            nombre: base?.descripcion || 'EMPRESA',
            rtn: campo('RTN'),
            direccion: campo('DIRECCION'),
            telefono: campo('TELEFONO'),
            correo: campo('CORREO'),
            mensajeFactura: base?.msjfactura || '',
            mensajeDevolucion: base?.msjdevfactura || '',
          };
        })
        .catch(() => ({ nombre: 'EMPRESA' }));
    }
    return this.empresaImpresionCache;
  }

  /** Totales del pedido: misma fórmula que checkoutPedido (total = sub + ISV − descuentos) */
  private totalesPedido(dets: any[]): { subtotal: number; descuento: number; impuesto: number; total: number } {
    let subtotal = 0;
    let descuento = 0;
    let impuesto = 0;
    for (const d of dets ?? []) {
      const cant = Number(d.cantidad) || 0;
      const precio = Number(d.precioventa) || 0;
      subtotal += Number(d.subtotal) || cant * precio;
      descuento += Number(d.descuento) || 0;
      impuesto += Number(d.impuesto) || 0;
    }
    return { subtotal, descuento, impuesto, total: subtotal + impuesto - descuento };
  }

  /** Estado del pedido para el encabezado */
  private estadoPedido(p: any): string {
    return p?.sn_facturado === 'S' ? 'FACTURADO' : 'PENDIENTE';
  }

  /** TICKET de pedido — PDF 80mm (bobina térmica, Courier) */
  private buildPedidoTicketPdf(p: any, dets: any[], emp: any): any {
    const ancho = Math.round(ANCHO_TICKET_MM * MM_A_PT * 100) / 100;
    const anchoUtil = Math.round((ancho - 2 * MARGEN_TICKET_PT) * 100) / 100;

    const fecha = p?.fecharegistro
      ? new Date(p.fecharegistro).toLocaleDateString('es-HN', { day: '2-digit', month: '2-digit', year: 'numeric' })
      : '-';
    const hora = p?.fecharegistro
      ? new Date(p.fecharegistro).toLocaleTimeString('es-HN', { hour: '2-digit', minute: '2-digit' })
      : '-';
    const estado = this.estadoPedido(p);

    const content: any[] = [
      { text: emp.nombre || 'EMPRESA', bold: true, fontSize: 12, alignment: 'center', margin: [0, 0, 0, 2] },
      ...(emp.rtn ? [{ text: 'RTN: ' + emp.rtn, bold: true, fontSize: 7.5, alignment: 'center' }] : []),
      ...(emp.direccion ? [{ text: emp.direccion, fontSize: 7.5, alignment: 'center' }] : []),
      ...(emp.telefono ? [{ text: 'Tel: ' + emp.telefono, fontSize: 7.5, alignment: 'center' }] : []),
      this.sepTicket(anchoUtil),
      this.filaTicket('PEDIDO No.:', String(p?.pospedmaeId ?? ''), true, 9),
      this.filaTicket('Fecha:', `${fecha}  Hora: ${hora}`),
      this.filaTicket('Cliente:', String(p?.nombrecliente || 'N/A').substring(0, 30)),
      ...(p?.nrotelefono ? [this.filaTicket('Tel. Cliente:', String(p.nrotelefono))] : []),
      this.filaTicket('Estado:', estado + (p?.sn_facturado === 'S' && p?.facturaId ? ` (Factura #${p.facturaId})` : ''), true),
      this.sepTicket(anchoUtil),
    ];

    // ----- Detalle de artículos -----
    const body: any[] = [
      [
        { text: 'ARTÍCULO', bold: true, fontSize: 7 },
        { text: 'CANT × P.U.', bold: true, fontSize: 7, alignment: 'right' },
        { text: 'TOTAL', bold: true, fontSize: 7, alignment: 'right' },
      ],
      ...dets.map((d: any) => {
        const cant = Number(d.cantidad) || 0;
        const precio = Number(d.precioventa) || 0;
        const tot = Number(d.subtotal) || cant * precio;
        const desc = d.descripcion || d.codbarra || `#${d.productoId}`;
        const cod = d.codbarra && d.descripcion ? ` (${d.codbarra})` : '';
        const descMonto = Number(d.descuento) || 0;
        return [
          { text: [
            { text: desc + cod + '\n', fontSize: 7.5 },
            ...(descMonto > 0 ? [{ text: 'Desc: L ' + this.formatNum(descMonto), fontSize: 6.5, color: '#555555' }] : []),
          ] },
          { text: `${cant} × ${this.formatNum(precio)}`, fontSize: 7.5, alignment: 'right' },
          { text: this.formatNum(tot), fontSize: 7.5, alignment: 'right' },
        ];
      }),
    ];
    content.push(
      { table: { widths: ['*', 58, 52], body }, layout: 'noBorders', margin: [0, 2, 0, 2] },
      this.sepTicket(anchoUtil),
    );

    // ----- Totales -----
    const t = this.totalesPedido(dets);
    content.push(
      this.filaTicket('Subtotal:', 'L ' + this.formatNum(t.subtotal)),
      this.filaTicket('-Descuentos:', 'L ' + this.formatNum(t.descuento)),
      this.filaTicket('ISV:', 'L ' + this.formatNum(t.impuesto)),
      this.filaTicket('TOTAL PEDIDO:', 'L ' + this.formatNum(t.total), true, 10),
      this.sepTicket(anchoUtil),
      { text: 'Documento NO fiscal - pedido de venta', fontSize: 6.5, alignment: 'center', color: '#555555' },
      { text: 'No equivale a factura', fontSize: 6.5, alignment: 'center', color: '#555555' },
      { text: 'Impreso: ' + this.fechaLarga(new Date()) + '  ' + this.horaCorta(new Date()), fontSize: 6.5, alignment: 'center', color: '#555555', margin: [0, 2, 0, 0] },
    );

    return {
      pageSize: { width: ancho, height: this.alturaPedidoTicketPdf(dets.length) },
      pageMargins: [MARGEN_TICKET_PT, MARGEN_TICKET_PT, MARGEN_TICKET_PT, MARGEN_TICKET_PT],
      content,
      defaultStyle: { font: 'Courier', fontSize: 8 },
    };
  }

  /** Altura estimada del ticket de pedido (una sola página) */
  private alturaPedidoTicketPdf(items: number): number {
    return Math.max(360, Math.ceil(320 + items * 26));
  }

  /** CARTA de pedido — PDF pdfMake (LETTER) */
  private buildPedidoCartaPdf(p: any, dets: any[], emp: any): any {
    const t = this.totalesPedido(dets);
    const fecha = this.fechaLarga(p?.fecharegistro);
    const hora = this.horaCorta(p?.fecharegistro);
    const estado = this.estadoPedido(p);

    const detRows = dets.map((d: any, i: number) => [
      '' + (i + 1),
      (d.descripcion || d.codbarra || '') + (d.descripcion && d.codbarra ? ` (${d.codbarra})` : ''),
      '' + (Number(d.cantidad) || 0),
      'L ' + this.formatNum(Number(d.precioventa) || 0),
      'L ' + this.formatNum(Number(d.descuento) || 0),
      'L ' + this.formatNum(Number(d.subtotal) || (Number(d.cantidad) || 0) * (Number(d.precioventa) || 0)),
    ]);

    return {
      pageSize: 'LETTER',
      pageMargins: [40, 60, 40, 60],
      content: [
        { text: emp.nombre || 'EMPRESA', style: 'header', alignment: 'center' },
        { text: emp.rtn ? 'RTN: ' + emp.rtn : '', alignment: 'center', fontSize: 9 },
        { text: emp.direccion || '', alignment: 'center', fontSize: 9 },
        { text: emp.telefono ? 'Tel: ' + emp.telefono : '', alignment: 'center', fontSize: 9 },
        { text: '\n' },
        { columns: [
          { text: '', width: '*' },
          { text: [
            { text: estado + '\n', bold: true, fontSize: 12, color: estado === 'PENDIENTE' ? '#f59e0b' : '#10b981' },
            { text: 'PEDIDO ', bold: true, fontSize: 16 },
            { text: '#' + (p?.pospedmaeId ?? ''), fontSize: 16 },
            '\n',
            { text: 'Fecha: ', bold: true }, fecha + '\n',
            { text: 'Hora: ', bold: true }, hora,
            ...(p?.sn_facturado === 'S' && p?.facturaId ? ['\n', { text: 'Factura: ', bold: true }, '#' + p.facturaId] : []),
          ], width: '*', alignment: 'right' },
        ] },
        { text: '\n' },
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1, lineColor: '#e2e8f0' }] },
        { text: '\n' },
        { columns: [
          { text: [
            { text: 'CLIENTE\n', bold: true, fontSize: 10 },
            p?.nombrecliente || 'Sin cliente', '\n',
            p?.nrotelefono || '',
          ], width: '*' },
          { text: [
            { text: 'DATOS DEL PEDIDO\n', bold: true, fontSize: 10 },
            'Pedido #' + (p?.pospedmaeId ?? ''), '\n',
            'Envío gratis: ' + (p?.sn_enviogratis === 'S' ? 'Sí' : 'No'),
          ], width: '*' },
        ] },
        { text: '\n' },
        {
          table: {
            headerRows: 1,
            widths: [30, '*', 50, 70, 60, 70],
            body: [
              [
                { text: '#', style: 'tableHeader' },
                { text: 'Producto', style: 'tableHeader' },
                { text: 'Cant.', style: 'tableHeader', alignment: 'right' },
                { text: 'Precio', style: 'tableHeader', alignment: 'right' },
                { text: 'Desc.', style: 'tableHeader', alignment: 'right' },
                { text: 'Subtotal', style: 'tableHeader', alignment: 'right' },
              ],
              ...detRows,
            ],
          },
          layout: 'lightHorizontalLines',
        },
        { text: '\n' },
        {
          alignment: 'right',
          columns: [
            { width: '*', text: '' },
            { width: 250, text: [
              { text: 'Subtotal: ', bold: true }, 'L ' + this.formatNum(t.subtotal),
              '\n', { text: '-Descuentos: ', bold: true }, 'L ' + this.formatNum(t.descuento),
              '\n', { text: 'ISV: ', bold: true }, 'L ' + this.formatNum(t.impuesto),
              '\n', { text: 'Total pedido: ', bold: true, fontSize: 14 }, { text: 'L ' + this.formatNum(t.total), bold: true, fontSize: 14, color: '#10b981' },
            ] },
          ],
        },
        { text: '\n' },
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1, lineColor: '#e2e8f0' }] },
        { text: '\n' },
        { text: 'Documento NO fiscal - pedido de venta. No equivale a factura.', fontSize: 9, alignment: 'center', color: '#64748b' },
        { text: 'Impreso: ' + this.fechaLarga(new Date()) + ' ' + this.horaCorta(new Date()), fontSize: 9, alignment: 'center', color: '#64748b' },
        { text: '\u00a1Gracias por su compra!', bold: true, fontSize: 11, alignment: 'center' },
        { text: emp.mensajeDevolucion || '', alignment: 'center', fontSize: 8, italics: true, color: '#64748b' },
        { text: emp.mensajeFactura || '', alignment: 'center', fontSize: 8, italics: true, color: '#64748b' },
      ],
      styles: {
        header: { fontSize: 18, bold: true },
        tableHeader: { bold: true, fontSize: 9, color: 'white', fillColor: '#10b981' },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  // =========================================================================
  // PLANILLA — RECIBO DE PAGO (línea por empleado: plepladet)
  // =========================================================================

  /**
   * Imprime el recibo de pago de UNA línea de planilla (empleado) en el
   * formato parametrizado (TICKET 80mm / CARTA LETTER). Los montos salen
   * de la línea seleccionada en la tabla (mismos valores que ve el usuario).
   * Documento NO fiscal: no toca CAI/correlativos.
   */
  async imprimirReciboPlanilla(data: ReciboPlanillaData): Promise<void> {
    const emp = await this.cargarEmpresaImpresion();
    const formato = await this.getFormatoImpresion();
    const doc =
      formato === 'TICKET'
        ? this.buildReciboPlanillaTicket(data, emp)
        : this.buildReciboPlanillaCarta(data, emp);
    const pdfMake = await this.cargarPdfMake();
    const blob: Blob = await pdfMake.createPdf(doc).getBlob();
    this.imprimirBlobEnIframe(blob);
  }

  /** Egresos del recibo con signo negativo (IHSS, RAP, RTF, Vecinal, Otras Ded.) */
  private egresosRecibo(m: ReciboPlanillaMontos): { label: string; monto: number }[] {
    return [
      { label: 'IHSS', monto: -Number(m.ihss || 0) },
      { label: 'RAP', monto: -Number(m.rap || 0) },
      { label: 'RTF', monto: -Number(m.rtf || 0) },
      { label: 'Imp. Vecinal', monto: -Number(m.vecinal || 0) },
      { label: 'Otras Deducciones', monto: -Number(m.otras || 0) },
    ];
  }

  /** Ingresos del recibo con signo positivo (Comisiones, H. Extras, Bonos) */
  private ingresosRecibo(m: ReciboPlanillaMontos): { label: string; monto: number }[] {
    return [
      { label: 'Comisiones', monto: Number(m.comisiones || 0) },
      { label: 'Horas Extras', monto: Number(m.horasExtras || 0) },
      { label: 'Bonos', monto: Number(m.bonos || 0) },
    ];
  }

  /** TICKET de recibo de planilla — PDF 80mm (bobina térmica, Courier) */
  private buildReciboPlanillaTicket(data: ReciboPlanillaData, emp: any): any {
    const m = data.montos;
    const ancho = Math.round(ANCHO_TICKET_MM * MM_A_PT * 100) / 100;
    const anchoUtil = Math.round((ancho - 2 * MARGEN_TICKET_PT) * 100) / 100;
    const egresos = this.egresosRecibo(m);
    const ingresos = this.ingresosRecibo(m);
    const totEgresos = egresos.reduce((s, e) => s + e.monto, 0);
    const totIngresos = ingresos.reduce((s, e) => s + e.monto, 0);
    const signo = (v: number) => (v < 0 ? '-' : '') + this.formatNum(Math.abs(v));

    const content: any[] = [
      { text: emp.nombre || 'EMPRESA', bold: true, fontSize: 12, alignment: 'center', margin: [0, 0, 0, 2] },
      ...(emp.rtn ? [{ text: 'RTN: ' + emp.rtn, bold: true, fontSize: 7.5, alignment: 'center' }] : []),
      ...(emp.direccion ? [{ text: emp.direccion, fontSize: 7.5, alignment: 'center' }] : []),
      ...(emp.telefono ? [{ text: 'Tel: ' + emp.telefono, fontSize: 7.5, alignment: 'center' }] : []),
      this.sepTicket(anchoUtil),
      { text: 'RECIBO DE PAGO', bold: true, fontSize: 11, alignment: 'center', margin: [0, 2, 0, 2] },
      this.filaTicket('Planilla:', data.periodo + (data.nroplanilla ? `  #${data.nroplanilla}` : ''), true, 9),
      this.filaTicket('Empleado:', String(data.empleado.nombre || '').substring(0, 34)),
      this.filaTicket('Fecha:', this.fechaLarga(data.fecha ?? new Date())),
      this.sepTicket(anchoUtil),
      this.filaTicket('SALARIO BRUTO:', 'L ' + this.formatNum(Number(m.sueldobruto) || 0), true, 9),
      { text: 'EGRESOS', bold: true, fontSize: 7.5, margin: [0, 4, 0, 1] },
      ...egresos.map((e) => this.filaTicket('  ' + e.label + ':', signo(e.monto))),
      this.filaTicket('  Total egresos:', signo(totEgresos), true, 8),
      { text: 'INGRESOS', bold: true, fontSize: 7.5, margin: [0, 4, 0, 1] },
      ...ingresos.map((e) => this.filaTicket('  ' + e.label + ':', this.formatNum(e.monto))),
      this.filaTicket('  Total ingresos:', this.formatNum(totIngresos), true, 8),
      this.sepTicket(anchoUtil),
      this.filaTicket('NETO A PAGAR:', 'L ' + this.formatNum(Number(m.neto) || 0), true, 11),
      this.sepTicket(anchoUtil),
      {
        columns: [
          { text: '\n___________________\nElaborado por', width: '*', alignment: 'center', fontSize: 7 },
          { text: '\n___________________\nRecibí conforme', width: '*', alignment: 'center', fontSize: 7 },
        ],
        margin: [0, 6, 0, 2],
      },
      { text: 'Documento de pago - no fiscal', fontSize: 6.5, alignment: 'center', color: '#555555', margin: [0, 6, 0, 0] },
      { text: 'Impreso: ' + this.fechaLarga(new Date()) + '  ' + this.horaCorta(new Date()), fontSize: 6.5, alignment: 'center', color: '#555555' },
    ];

    // Altura estimada (una sola página; se redondea hacia arriba para que
    // las firmas y el pie nunca queden cortados).
    const filas = 4 /* empresa */ + 4 /* datos */ + egresos.length + ingresos.length + 6 /* títulos/totales */;
    const alto = Math.max(560, Math.ceil(360 + filas * 13 + 90));

    return {
      pageSize: { width: ancho, height: alto },
      pageMargins: [MARGEN_TICKET_PT, MARGEN_TICKET_PT, MARGEN_TICKET_PT, MARGEN_TICKET_PT],
      content,
      defaultStyle: { font: 'Courier', fontSize: 8 },
    };
  }

  /** CARTA de recibo de planilla — PDF pdfMake (LETTER) */
  private buildReciboPlanillaCarta(data: ReciboPlanillaData, emp: any): any {
    const m = data.montos;
    const egresos = this.egresosRecibo(m);
    const ingresos = this.ingresosRecibo(m);
    const totEgresos = egresos.reduce((s, e) => s + e.monto, 0);
    const totIngresos = ingresos.reduce((s, e) => s + e.monto, 0);
    const fecha = this.fechaLarga(data.fecha ?? new Date());

    /** Celda monto con signo (egresos en negativo) */
    const celdaMonto = (monto: number, bold = false, size?: number) => ({
      text: (monto < 0 ? '-L ' : 'L ') + this.formatNum(Math.abs(monto)),
      alignment: 'right',
      bold,
      ...(size ? { fontSize: size } : {}),
    });
    /** Fila grupo (EGRESOS/INGRESOS) que ocupa las 2 columnas */
    const filaGrupo = (texto: string) =>
      [{ text: texto, colSpan: 2, bold: true, fillColor: '#f1f5f9', margin: [0, 3, 0, 3] }, {}];

    const body: any[] = [
      [
        { text: 'CONCEPTO', style: 'tableHeader' },
        { text: 'MONTO', style: 'tableHeader', alignment: 'right' },
      ],
      [
        { text: 'Salario Bruto', bold: true },
        celdaMonto(Number(m.sueldobruto) || 0, true),
      ],
      filaGrupo('EGRESOS (descuentos)'),
      ...egresos.map((e) => [e.label, celdaMonto(e.monto)]),
      [{ text: 'Total Egresos', bold: true }, celdaMonto(totEgresos, true)],
      filaGrupo('INGRESOS (adiciones)'),
      ...ingresos.map((e) => [e.label, celdaMonto(e.monto)]),
      [{ text: 'Total Ingresos', bold: true }, celdaMonto(totIngresos, true)],
      [
        { text: 'NETO A PAGAR', style: 'neto' },
        celdaMonto(Number(m.neto) || 0, true, 13),
      ],
    ];

    return {
      pageSize: 'LETTER',
      pageMargins: [40, 60, 40, 60],
      content: [
        { text: emp.nombre || 'EMPRESA', style: 'header', alignment: 'center' },
        { text: emp.rtn ? 'RTN: ' + emp.rtn : '', alignment: 'center', fontSize: 9 },
        { text: emp.direccion || '', alignment: 'center', fontSize: 9 },
        { text: emp.telefono ? 'Tel: ' + emp.telefono : '', alignment: 'center', fontSize: 9 },
        { text: '\n' },
        {
          columns: [
            { text: '', width: '*' },
            {
              text: [
                { text: 'RECIBO DE PAGO\n', bold: true, fontSize: 16 },
                { text: 'Planilla: ', bold: true },
                data.periodo + (data.nroplanilla ? ` (#${data.nroplanilla})` : ''),
                '\n',
                { text: 'Fecha de emisión: ', bold: true },
                fecha,
              ],
              width: '*',
              alignment: 'right',
            },
          ],
        },
        { text: '\n' },
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1, lineColor: '#e2e8f0' }] },
        { text: '\n' },
        {
          columns: [
            { text: [{ text: 'EMPLEADO\n', bold: true, fontSize: 10 }, data.empleado.nombre || '-'], width: '*' },
          ],
        },
        { text: '\n' },
        { table: { headerRows: 1, widths: ['*', 140], body }, layout: 'lightHorizontalLines' },
        { text: '\n' },
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 515, y2: 0, lineWidth: 1, lineColor: '#e2e8f0' }] },
        { text: '\n' },
        {
          columns: [
            { text: '\n____________________________\nElaborado por', width: '*', alignment: 'center', fontSize: 9 },
            { text: '\n____________________________\nRecibí conforme', width: '*', alignment: 'center', fontSize: 9 },
          ],
        },
        { text: '\nDocumento de pago - no fiscal', fontSize: 8, alignment: 'center', color: '#64748b', margin: [0, 10, 0, 0] },
        { text: 'Impreso: ' + this.fechaLarga(new Date()) + ' ' + this.horaCorta(new Date()), fontSize: 8, alignment: 'center', color: '#64748b' },
      ],
      styles: {
        header: { fontSize: 18, bold: true },
        tableHeader: { bold: true, fontSize: 9, color: 'white', fillColor: '#10b981' },
        neto: { bold: true, fontSize: 13, color: '#10b981' },
      },
      defaultStyle: { fontSize: 10 },
    };
  }

  // =========================================================================
  // UTILIDADES
  // =========================================================================

  /**
   * Inicializa pdfmake (v0.3) con sus fuentes oficiales.
   * En pdfmake 0.3 la asignación `pdfMake.vfs = ...` ya NO funciona (propiedad
   * de legado): el motor lee `virtualfs` y `fonts`, que se cargan con estos
   * métodos. Sin ellos el ticket lanza "Font 'Courier' ... is not defined" y
   * la carta "File 'Roboto-Regular.ttf' not found in virtual file system".
   */
  cargarPdfMake(): Promise<any> {
    if (!this.pdfMakeInit) {
      this.pdfMakeInit = this.inicializarPdfMake();
    }
    return this.pdfMakeInit;
  }

  private async inicializarPdfMake(): Promise<any> {
    const pdfMake: any = (await import('pdfmake/build/pdfmake')).default;

    // Roboto (TTF en base64) — fuente por defecto del formato CARTA
    const pdfFontsMod: any = await import('pdfmake/build/vfs_fonts');
    const pdfFonts = pdfFontsMod.default ?? pdfFontsMod;
    pdfMake.addVirtualFileSystem(pdfFonts.pdfMake ? pdfFonts.pdfMake.vfs : pdfFonts);

    // Courier estándar (AFM) — tipografía monoespaciada del TICKET.
    // El contenedor incluye Courier.afm + Courier-Bold.afm y el mapeo
    // fonts.Courier (normal/bold/italics/bolditalics).
    const courierMod: any = await import('pdfmake/build/standard-fonts/Courier');
    pdfMake.addFontContainer(courierMod.default ?? courierMod);

    // Courier-Oblique / Courier-BoldOblique: no vienen en el contenedor oficial
    // y son necesarios para los mensajes en itálica del ticket.
    pdfMake.addVirtualFileSystem({
      'data/Courier-Oblique.afm': { data: COURIER_OBLIQUE_AFM, encoding: 'utf8' },
      'data/Courier-BoldOblique.afm': { data: COURIER_BOLD_OBLIQUE_AFM, encoding: 'utf8' },
    });

    return pdfMake;
  }

  private resumenPagoTicket(
    pagos: any[],
    factura: any,
  ): { etiqueta: string; monto: number; cambio: number; hayEfectivo: boolean } {
    const efectivoPagos = pagos.reduce(
      (s: number, p: any) => s + (Number(p.importe_efectivo) || 0),
      0,
    );
    const hayEfectivo = efectivoPagos > 0;
    const otrosPagos = pagos.filter((p: any) => Number(p.importe_otros) > 0);
    const esTarjeta = otrosPagos.some((p: any) =>
      this.etiquetaFormaPago(p.formapagoId).toLowerCase().includes('tarjeta'),
    );
    const etiqueta = hayEfectivo
      ? 'PAGO EN EFECTIVO:'
      : esTarjeta
        ? 'CON TARJETA:'
        : 'PAGO CON TRANSFERENCIA:';
    const monto = hayEfectivo
      ? Number(factura?.efectivo_recibido) || efectivoPagos
      : otrosPagos.reduce((s: number, p: any) => s + (Number(p.importe_otros) || 0), 0);
    return {
      etiqueta,
      monto,
      cambio: Number(factura?.importe_cambio) || 0,
      hayEfectivo,
    };
  }

  /** Etiqueta de la forma de pago (usa el catálogo precargado en buildPdf) */
  private etiquetaFormaPago(formapagoId: number): string {
    const fp = this.formasPagoList.find((f) => f.value === formapagoId);
    return fp?.label || `Pago #${formapagoId}`;
  }

  private cargarFormasPago(): Promise<{ label: string; value: number }[]> {
    if (!this.formasPago) {
      this.formasPago = firstValueFrom(this.api.get<any[]>('/parametros/formas-pago'))
        .then((items) => (items ?? []).map((i) => ({ label: i.descripcion, value: i.formapagoId })))
        .catch(() => []);
    }
    return this.formasPago;
  }

  private getEstadoLabel(f: any): string {
    if (f?.sn_anulada === 'S') return 'Anulada';
    if (f?.sn_pagada === 'S') return 'Pagada';
    return 'Pendiente';
  }

  private fechaLarga(fecha: string | Date): string {
    if (!fecha) return '-';
    const d = new Date(fecha);
    return d.toLocaleDateString('es-HN', { day: '2-digit', month: 'long', year: 'numeric' });
  }

  /**
   * Fecha corta dd/mm/yyyy. Si viene como string ISO/fecha ('YYYY-MM-DD...'
   * o 'YYYY-MM-DDTHH:mm:ss'), se extrae la parte de fecha tal cual para
   * evitar el desfase de zona horaria al pasar por Date.
   */
  private fechaCorta(fecha: string | Date): string {
    if (!fecha) return '-';
    if (typeof fecha === 'string') {
      const m = fecha.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) return `${m[3]}/${m[2]}/${m[1]}`;
    }
    const d = new Date(fecha);
    return d.toLocaleDateString('es-HN', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  private horaCorta(fecha: string | Date): string {
    if (!fecha) return '-';
    const d = new Date(fecha);
    return d.toLocaleTimeString('es-HN', { hour: '2-digit', minute: '2-digit' });
  }

  private formatNum(n: number): string {
    return Number(n).toLocaleString('es-HN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
}
