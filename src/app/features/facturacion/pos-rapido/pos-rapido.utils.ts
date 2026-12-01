import type {
  EstadoStock,
  LineaPos,
  ParametrosImpuesto,
  TarjetaProducto,
  TotalesPos,
} from './pos-rapido.models';

/** Tasa de ISV por defecto cuando /parametros no responde */
export const TASA_ISV_DEFECTO = 0.15;

export const TASA_ISV_18 = 0.18;

/** Tarjetas visibles por página del catálogo (evita renderizar miles de nodos) */
export const TARJETAS_POR_PAGINA = 48;

/** Dígitos mínimos para considerar que el lector disparó un código completo */
export const MIN_DIGITOS_ESCANEO = 13;

/** Redondeo monetario a 2 decimales */
export function redondear(valor: number): number {
  return Math.round(valor * 100) / 100;
}

/** Formato de moneda HNL */
export function moneda(valor: number | undefined | null): string {
  return (Number(valor) || 0).toLocaleString('es-HN', {
    style: 'currency',
    currency: 'HNL',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Clasifica el estado de stock de un producto */
export function estadoStock(existencia: number, stockMinimo = 0): EstadoStock {
  if (!(existencia > 0)) return 'AGOTADO';
  return existencia <= stockMinimo ? 'BAJO' : 'ALTA';
}

/**
 * Tasa de ISV de una línea: la del impuesto ASIGNADO AL PRODUCTO
 * (tproducto.impuestoId → ttipoimpuestos.porcentaje). Si el producto no
 * trae impuestoId o el id no está en el catálogo, usa la tasa global.
 */
export function resolverTasa(
  params: ParametrosImpuesto | null | undefined,
  impuestoId?: number | null,
): number {
  if (impuestoId != null) {
    const t = params?.tasas?.[String(impuestoId)];
    if (typeof t === 'number' && Number.isFinite(t) && t >= 0) return t;
  }
  return params?.tasa ?? TASA_ISV_DEFECTO;
}

/**
 * Calcula ISV, ISV exento y subtotal de una línea.
 *
 * `precioIncluyeImpuesto` refleja el parámetro sn_impuestoincluido: cuando el
 * precio de venta ya trae el ISV, este solo se desglosa (no se suma de nuevo)
 * para que el total no quede inflado.
 *
 * `exenta` (sn_excenta = 'S') anula el ISV cobrado y lo registra en
 * `impuestoExcento` (el importe de la constancia).
 *
 * La tasa NO es global: sale del `impuestoId` del producto de la línea
 * (ver `resolverTasa`).
 */
export function calcularLinea(
  cantidad: number,
  precio: number,
  descuentoPct: number,
  params: ParametrosImpuesto,
  exenta = false,
  impuestoId?: number | null,
): { impuesto: number; impuestoExcento: number; subTotal: number } {
  const tasa = resolverTasa(params, impuestoId);
  const bruto = redondear(cantidad * precio);
  const baseBruta = redondear(bruto * (1 - descuentoPct / 100));

  if (params.precioIncluyeImpuesto) {
    // El precio ya trae ISV: base = precio/(1+tasa), el descuento se aplica
    // a ESA base y el ISV se recalcula sobre la base descontada.
    const base = tasa > 0 ? redondear(bruto / (1 + tasa)) : bruto;
    const descMonto = redondear(base * (descuentoPct / 100));
    const baseDesc = redondear(base - descMonto);
    const isv = redondear(baseDesc * tasa);
    return {
      impuesto: exenta ? 0 : isv,
      impuestoExcento: exenta ? isv : 0,
      subTotal: redondear(baseDesc + isv),
    };
  }

  const isv = redondear(baseBruta * tasa);
  return {
    impuesto: exenta ? 0 : isv,
    impuestoExcento: exenta ? isv : 0,
    subTotal: redondear(baseBruta + (exenta ? 0 : isv)),
  };
}

/**
 * Totales del ticket a partir de las líneas ya calculadas.
 *
 * Cuando `precioIncluyeImpuesto` es true, el precio de venta YA trae el ISV:
 * el `bruto` mostrado debe ser la base neta (sin impuesto) para que la
 * identidad `Subtotal - Descuento + Impuesto = Gran Total` sea válida.
 * Ejemplo: 21.00 / 1.15 = 18.26 + 2.74 = 21.00.
 */
export function calcularTotales(filas: LineaPos[], params?: ParametrosImpuesto): TotalesPos {
  const incluido = params?.precioIncluyeImpuesto === true;

  let bruto = 0;
  let base = 0;
  let descuento = 0;
  let impuesto = 0;
  let importeExcento = 0;
  let total = 0;
  let items = 0;
  let baseGravada15 = 0;
  let isv15 = 0;
  let baseGravada18 = 0;
  let isv18 = 0;
  let importeExentoNeto = 0;
  let importeExoneradoNeto = 0;

  for (const fila of filas) {
    const b = fila.cantidad * fila.precio;
    const tasaFila = resolverTasa(params, fila.impuestoId);
    const exenta = (fila.impuestoExcento ?? 0) > 0 && (fila.impuesto ?? 0) === 0;
    if (incluido) {
      const baseLinea = tasaFila > 0 ? b / (1 + tasaFila) : b;
      const descLinea = baseLinea * (fila.descuentoPct / 100);
      base += baseLinea;
      descuento += descLinea;
      if (!exenta) impuesto += (baseLinea - descLinea) * tasaFila;
    } else {
      const brutoFila = redondear(b);
      bruto += brutoFila;
      descuento += redondear(brutoFila * (fila.descuentoPct / 100));
      impuesto += fila.impuesto;
    }
    const baseNeta = redondear(fila.subTotal - fila.impuesto);
    if (exenta && tasaFila > 0) {
      importeExoneradoNeto += baseNeta;
    } else if (tasaFila === 0) {
      importeExentoNeto += baseNeta;
    } else if (Math.abs(tasaFila - TASA_ISV_18) < 0.0001) {
      baseGravada18 += baseNeta;
      isv18 += fila.impuesto;
    } else {
      baseGravada15 += baseNeta;
      isv15 += fila.impuesto;
    }
    importeExcento += fila.impuestoExcento ?? 0;
    total += fila.subTotal;
    items += fila.cantidad;
  }

  const subTotalR = redondear(incluido ? base - descuento : bruto);
  const impuestoR = redondear(impuesto);
  const descuentoR = redondear(descuento);
  const baseGravada15R = redondear(baseGravada15);
  const isv15R = redondear(isv15);
  const baseGravada18R = redondear(baseGravada18);
  const isv18R = redondear(isv18);
  const importeExentoNetoR = redondear(importeExentoNeto);
  const importeExoneradoNetoR = redondear(importeExoneradoNeto);

  return {
    bruto: subTotalR,
    descuento: descuentoR,
    impuesto: impuestoR,
    total: incluido ? redondear(subTotalR + impuestoR) : redondear(total),
    items,
    importeExcento: redondear(importeExcento),
    subtotalNeto: redondear(
      baseGravada15R + baseGravada18R + importeExentoNetoR + importeExoneradoNetoR,
    ),
    baseGravada15: baseGravada15R,
    isv15: isv15R,
    baseGravada18: baseGravada18R,
    isv18: isv18R,
    importeExentoNeto: importeExentoNetoR,
    importeExoneradoNeto: importeExoneradoNetoR,
  };
}

/** ¿El texto tecleado tiene pinta de ser un código escaneado completo? */
export function esEscaneo(texto: string): boolean {
  const limpio = texto.replace(/\s/g, '');
  return limpio.length >= MIN_DIGITOS_ESCANEO && /^\d+$/.test(limpio);
}

/** Filtra el catálogo por código de barras o descripción */
export function filtrarCatalogo(productos: TarjetaProducto[], consulta: string): TarjetaProducto[] {
  const q = consulta.trim().toLowerCase();
  if (!q) return productos;
  return productos.filter(
    (p) =>
      p.codbarra.toLowerCase().includes(q) ||
      p.descripcion.toLowerCase().includes(q) ||
      String(p.productoId) === q,
  );
}

/** Normaliza valores numéricos que pueden llegar como texto o null */
export function aNumero(valor: unknown, porDefecto = 0): number {
  const n = Number(valor);
  return Number.isFinite(n) ? n : porDefecto;
}
