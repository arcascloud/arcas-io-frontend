import { Component, inject, signal, computed, OnInit, DestroyRef, ViewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule, ReactiveFormsModule, FormBuilder, FormGroup, Validators } from '@angular/forms';
import { Router, ActivatedRoute } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { InputNumberModule } from 'primeng/inputnumber';
import { SelectModule } from 'primeng/select';
import { TableModule } from 'primeng/table';
import { ToolbarModule } from 'primeng/toolbar';
import { TagModule } from 'primeng/tag';
import { TooltipModule } from 'primeng/tooltip';
import { DialogModule } from 'primeng/dialog';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';
import { AutoComplete, AutoCompleteModule, AutoCompleteCompleteEvent, AutoCompleteSelectEvent } from 'primeng/autocomplete';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogRef } from 'primeng/dynamicdialog';
import { forkJoin } from 'rxjs';
import { ApiService } from '../../../../core/services/api.service';
import { FacturacionService } from '../../../../core/services/facturacion.service';
import { FacturaImpresionService } from '../../../../core/services/factura-impresion.service';
import { AuthService } from '../../../../core/services/auth.service';
import { NavegacionService } from '../../../../core/services/navegacion.service';
import { Producto } from '../../../../core/models/inventario.models';
import { ProductosHelperList } from '../../../helpers/productos';
import { esBajoDemanda } from '../../../../core/utils/stock';
import { FooterHelper } from '../../../helpers/footer';

interface FilaDet {
  fila: number;
  /** ID del detalle existente (edición); null en líneas nuevas */
  poscotdetId?: number | null;
  productoId: number | null;
  codbarra: string;
  descripcion: string;
  imagenUrl?: string | null;
  estado?: string;
  cantidad: number;
  precio: number;
  subTotal: number;
  /** Impuesto del producto (tproducto.impuestoId) — define su tasa de ISV */
  impuestoId?: number | null;
  /** Importe del descuento de la línea (poscotdet.descuento) */
  descuento: number;
}

@Component({
  selector: 'app-cotizaciones-form',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ReactiveFormsModule,
    ButtonModule,
    InputTextModule,
    InputNumberModule,
    SelectModule,
    TableModule,
  ToolbarModule,
  TagModule,
  TooltipModule,
  DialogModule,
  IconFieldModule,
  InputIconModule,
  AutoCompleteModule,
  ],
  providers: [DialogService],
  templateUrl: './cotizaciones-form.html',
  styleUrl: './cotizaciones-form.scss',
})
export class CotizacionesForm implements OnInit {
  private fb = inject(FormBuilder);
  private router = inject(Router);
  private route = inject(ActivatedRoute);
  private api = inject(ApiService);
  private service = inject(FacturacionService);
  private impresion = inject(FacturaImpresionService);
  private msgs = inject(MessageService);
  private destroyRef = inject(DestroyRef);
  private auth = inject(AuthService);
  private nav = inject(NavegacionService);
  ref: DynamicDialogRef | undefined;

  form!: FormGroup;

  esEdicion = signal(false);
  cargando = signal(false);
  guardando = signal(false);
  titulo = signal('Nueva Cotizacion');

  gestores = signal<any[]>([]);
  descuentos = signal<any[]>([]);

  filas = signal<FilaDet[]>([]);
  /** IDs de detalle tal como se cargaron (para sincronizar altas/bajas en edición) */
  detallesCargados = signal<number[]>([]);
  totales = signal({ subTotal: 0, descuento: 0, impuesto: 0, total: 0 });
  mae = signal<any>(null);

  qProducto = signal('');
  /** Sugerencias del autocompletado de productos */
  sugerenciasProducto = signal<Producto[]>([]);
  /** Evita el bucle clear() → (onClear) → clear() */
  private limpiandoAutocomplete = false;
  dialogProductos = signal(false);
  dialogCorreo = signal(false);
  empresaDet = signal<any[]>([]);
  empresaNombre = 'EMPRESA';
  emailDestino = signal('');
  emailValido = computed(() => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.emailDestino().trim()));
  productosArray: Producto[] = [];
  productosFiltrados = signal<Producto[]>([]);

  /** Producto solicitado bajo demanda: no exige existencia para agregarlo a la cotización */
  readonly esBajoDemanda = esBajoDemanda;

  /** Zoom de imagen en hover (mismo patrón que nueva-factura) */
  zoomVisible = signal(false);
  zoomUrl = signal('');
  zoomX = signal(0);
  zoomY = signal(0);

  private existenciasMap = new Map<number, number>();
  private imagenesMap = new Map<number, string>();
  /** descuentoId → porcentaje (tposdescuentos) para el cálculo por línea */
  private descuentosMap = new Map<number, number>();
  /** tempresas.fechasistema — fecha del sistema de la empresa (PDF) */
  private fechaSistema: string | Date | null = null;
  private tasaImpuesto = 0.15;
  /** sn_impuestoincluido del param-fac (módulo 3): mismo criterio que factura/POS */
  private impuestoIncluido = false;
  /** Catálogo impuestoId → tasa (cada línea usa la de su producto) */
  private tasasImpuestos = new Map<number, number>();
  private contadorFila = 0;
  private cotizacionId: number | null = null;

  constructor(public dialogService: DialogService) {}

  @ViewChild('buscadorProductos') buscadorProductos?: AutoComplete;

  ngOnInit() {
    this.buildForm();
    this.cargarGestores();
    this.cargarDescuentos();
    this.cargarImpuestos();
    this.cargarParamFac();
    this.cargarProductos();
    this.cargarEmpresa();

    const id = this.route.snapshot.paramMap.get('id');
    if (id && id !== 'nuevo') {
      this.esEdicion.set(true);
      this.cotizacionId = Number(id);
      this.titulo.set('Editar Cotizacion #' + id);
      this.cargando.set(true);
      this.cargarCotizacion(Number(id));
    }
  }

  private buildForm() {
    this.form = this.fb.group({
      Nombrecliente: ['', Validators.required],
      direccion: ['', Validators.required],
      correo: ['', Validators.pattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)],
      celular: ['', Validators.required],
      atendio: ['', Validators.required],
      gestorId: [null as number | null, Validators.required],
      descuentoId: [null as number | null],
    });
  }

  private cargarGestores() {
    this.api.get<any>('/parametros/gestores').pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        const items = res?.value ?? (Array.isArray(res) ? res : []);
        this.gestores.set((items ?? []).map((g: any) => ({
          label: g.nombre || 'Gestor #' + g.gestorId,
          value: g.gestorId,
        })));
      },
    });
  }

  /** Catálogo de descuentos (tposdescuentos) — mismo criterio que Nueva Factura */
  private cargarDescuentos() {
    this.api.get<any>('/facturacion/descuentos').pipe(takeUntilDestroyed(this.destroyRef)).subscribe((res) => {
      const items = res?.value ?? res ?? [];
      this.descuentosMap.clear();
      for (const d of items ?? []) {
        this.descuentosMap.set(d.descuentoId, Number(d.porcentaje) || 0);
      }
      this.descuentos.set(
        (items ?? [])
          .filter((d: any) => d.sn_activo === 'S')
          .map((d: any) => ({ label: d.descripcion, value: d.descuentoId })),
      );
      // El catálogo puede llegar después de las filas: recalcula descuentos
      this.recalcularDescuentosLineas();
    });
  }

  /** Catálogo de impuestos: tasa por impuestoId (cada línea usa la de su producto) */
  private cargarImpuestos() {
    this.api.get<any[]>('/parametros/impuestos').pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (items) => {
        this.tasasImpuestos.clear();
        for (const i of items ?? []) {
          if (i?.sn_activo === 'S' && i.impuestoId != null && i.porcentaje != null) {
            this.tasasImpuestos.set(Number(i.impuestoId), Number(i.porcentaje) / 100);
          }
        }
        this.recalcularTotales();
      },
    });
  }

  /** Parámetro de facturación: ¿el precio de venta ya incluye el ISV? */
  private cargarParamFac() {
    this.api.get<any>('/parametros/parametros/objeto?moduloId=3').pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (p) => {
        this.impuestoIncluido = p?.sn_impuestoincluido === 'S';
        this.recalcularDescuentosLineas();
      },
    });
  }

  /** Tasa ISV de la línea: la del impuesto del producto, con respaldo global */
  private tasaDeLinea(row: FilaDet): number {
    return this.tasaPorId(row.impuestoId);
  }

  private tasaPorId(impuestoId?: number | null): number {
    if (impuestoId != null) {
      const t = this.tasasImpuestos.get(impuestoId);
      if (typeof t === 'number' && Number.isFinite(t) && t >= 0) return t;
    }
    return this.tasaImpuesto;
  }

  /** Base imponible de un precio que ya trae ISV */
  private baseImponible(precio: number, impuestoId?: number | null): number {
    if (!this.impuestoIncluido) return precio;
    const tasa = this.tasaPorId(impuestoId);
    return tasa > 0 ? precio / (1 + tasa) : precio;
  }

  /** % del descuento seleccionado en el cabecera */
  pctDescuento(): number {
    const id = Number(this.form?.get('descuentoId')?.value);
    return id ? this.descuentosMap.get(id) ?? 0 : 0;
  }

  /** Precio unitario sin ISV (cuando el precio de venta ya lo incluye) */
  precioSinImpuesto(row: FilaDet): number {
    const precio = Number(row.precio) || 0;
    return Math.round(this.baseImponible(precio, row.impuestoId) * 100) / 100;
  }

  /** ISV de la línea, calculado sobre la base ya descontada */
  impuestoFila(row: FilaDet): number {
    const bruto = Math.round(((row.cantidad ?? 0) * (row.precio ?? 0)) * 100) / 100;
    const tasa = this.tasaDeLinea(row);
    if (tasa <= 0 || bruto <= 0) return 0;
    const brutoDesc = Math.round(bruto * (1 - this.pctDescuento() / 100) * 100) / 100;
    if (this.impuestoIncluido) {
      const base = this.baseImponible(brutoDesc, row.impuestoId);
      return Math.round((brutoDesc - base) * 100) / 100;
    }
    return Math.round(brutoDesc * tasa * 100) / 100;
  }

  /** Recalcula el descuento de todas las líneas (al cambiar el descuento del cabecera) */
  onDescuentoChange() {
    this.recalcularDescuentosLineas();
  }

  private recalcularDescuentosLineas() {
    if (!this.filas().length) return;
    this.filas.update((f) =>
      f.map((r) => {
        const bruto = Math.round((r.cantidad ?? 0) * (r.precio ?? 0) * 100) / 100;
        const brutoDesc = Math.round(bruto * (1 - this.pctDescuento() / 100) * 100) / 100;
        const baseAntes = this.baseImponible(bruto, r.impuestoId);
        const baseDesc = this.baseImponible(brutoDesc, r.impuestoId);
        return {
          ...r,
          descuento: Math.round((baseAntes - baseDesc) * 100) / 100,
          subTotal: this.impuestoIncluido ? Math.round(baseDesc * 100) / 100 : bruto,
        };
      }),
    );
    this.recalcularTotales();
  }


  private cargarProductos() {
    this.api.get<any[]>('/inventario/existencias').pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (items) => {
        const m = new Map<number, number>();
        for (const e of items ?? []) {
          const id = Number(e.productoId);
          m.set(id, (m.get(id) ?? 0) + Number(e.existencia ?? 0));
        }
        this.existenciasMap = m;

        this.api.get<any[]>('/inventario/productos').pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
          next: (prods) => {
            this.productosArray = ((prods ?? []) as Producto[]).filter((p) => m.has(Number(p.produtoId)));
            this.filtrarProductos();
            this.resolverDatosFilas();
          },
        });
      },
    });

    this.api.get<any[]>('/inventario/productos-img').pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (items) => {
        const m = new Map<number, string>();
        for (const i of items ?? []) {
          const id = Number(i.productoId);
          if (i.sn_activo === 'S' && i.img && !m.has(id)) {
            m.set(id, /^data:/i.test(i.img) ? i.img : 'data:image/png;base64,' + i.img);
          }
        }
        this.imagenesMap = m;
        this.resolverDatosFilas();
      },
    });
  }

  private cargarCotizacion(id: number) {
    this.api.get<any>('/facturacion/cotizaciones/' + id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (mae) => {
        this.mae.set(mae);
        this.form.patchValue({
          Nombrecliente: mae.Nombrecliente,
          direccion: mae.direccion,
          correo: mae.correo ?? '',
          celular: mae.celular ?? '',
          atendio: mae.atendio,
          gestorId: mae.gestorId,
          descuentoId: mae.descuentoId ?? null,
        });
        this.cargarDetalles(id);
      },
      error: () => {
        this.cargando.set(false);
        this.msgs.add({ severity: 'error', summary: 'Error', detail: 'Cotizacion no encontrada' });
        this.volver();
      },
    });
  }

  private cargarDetalles(cotizacionId: number) {
    this.api.get<any>('/facturacion/cotizaciones-det/mae/' + cotizacionId).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        const dets = res?.value ?? (Array.isArray(res) ? res : []);
        // Memoria de los detalles originales: permite borrar los que se quiten de la grilla
        this.detallesCargados.set(
          dets.map((d: any) => Number(d.poscotdetId)).filter((id: number) => !!id),
        );
        for (const d of dets) {
        const row: FilaDet = {
          fila: ++this.contadorFila,
          poscotdetId: Number(d.poscotdetId) || null,
          productoId: Number(d.productoId) || null,
            codbarra: d.codbarra ?? '',
            // La descripción se resuelve cuando llegan los productos (puede llegar después)
            descripcion: '',
            imagenUrl: this.imagenesMap.get(Number(d.productoId)) ?? null,
            estado: 'ALTA',
            cantidad: Number(d.cantidad) || 1,
            precio: Number(d.precio) || 0,
            subTotal: Number(d.subTotal) || 0,
            descuento: Number(d.descuento) || 0,
          };
          this.filas.update((f) => [...f, row]);
        }
        this.recalcularTotales();
        this.resolverDatosFilas();
        this.cargando.set(false);
      },
      error: () => {
        this.cargando.set(false);
      },
    });
  }

  private cargarEmpresa() {
    const empresaId = this.auth.currentUser()?.empresaId;
    if (!empresaId) return;
    this.api.get<any>('/companies/' + empresaId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((emp) => {
        this.empresaNombre = emp?.descripcion || 'EMPRESA';
        // Fecha del sistema de la empresa para el PDF (regla fechasistema)
        this.fechaSistema = emp?.fechasistema ?? null;
      });
    this.api.get<any>('/companies/det', { empresaId })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((det) => {
        const items = det?.value ?? (Array.isArray(det) ? det : []);
        this.empresaDet.set(items);
      });
  }

  filtrarProductos() {
    const q = this.qProducto().toLowerCase().trim();
    this.productosFiltrados.set(
      q
        ? this.productosArray.filter(
            (p) =>
              (p.codbarra ?? '').toLowerCase().includes(q) ||
              (p.descripcion ?? '').toLowerCase().includes(q),
          )
        : this.productosArray,
    );
  }

  /**
   * Resuelve datos de las filas que pueden llegar después que los detalles
   * (cargas asíncronas en paralelo): descripción real del producto, imagen
   * y estado según existencias (ALTA/BAJO/AGOTADO/SIN_STOCK).
   */
  private resolverDatosFilas() {
    const actuales = this.filas();
    if (!actuales.length) return;

    const resueltas = actuales.map((row) => {
      const producto =
        this.productosArray.find((p) => Number(p.produtoId) === Number(row.productoId)) ??
        this.productosArray.find(
          (p) => (p.codbarra ?? '').trim() === (row.codbarra ?? '').trim(),
        );
      const r: FilaDet = { ...row };

      if (!r.descripcion && producto) {
        r.descripcion = producto.descripcion;
      }
      if (!r.imagenUrl && row.productoId != null) {
        r.imagenUrl = this.imagenesMap.get(Number(row.productoId)) ?? null;
      }
      if (producto) {
        r.impuestoId = producto.impuestoId ?? null;
        const pid = Number(producto.produtoId);
        const tieneRegistro = this.existenciasMap.has(pid);
        const existencia = Number(this.existenciasMap.get(pid) ?? 0);
        const stockMin = Number((producto as any).stockMinimo ?? 0);
        r.estado = !tieneRegistro
          ? this.esBajoDemanda(producto)
            ? 'BAJO_DEMANDA'
            : 'SIN_STOCK'
          : existencia <= 0
            ? this.esBajoDemanda(producto)
              ? 'BAJO_DEMANDA'
              : 'AGOTADO'
            : stockMin > 0 && existencia <= stockMin
              ? 'BAJO'
              : 'ALTA';
      }
      return r;
    });

    this.filas.set(resueltas);
    // Los detalles cargados traen el bruto; se convierten a base descontada
    // para que la columna Subtotal cuadre con el pie.
    for (const r of this.filas()) this.recalcularFila(r);
    this.recalcularTotales();
  }

  /** Sugerencias del autocompletado: filtra el catálogo ya cargado; si no hay
   *  coincidencias locales, consulta el backend por código de barras. */
  filtrarProductosAC(event: AutoCompleteCompleteEvent): void {
    const q = String(event.query ?? '').trim().toLowerCase();
    if (!q) {
      this.sugerenciasProducto.set([]);
      return;
    }
    const local = this.productosArray.filter(
      (p) =>
        (p.codbarra ?? '').toLowerCase().includes(q) ||
        (p.descripcion ?? '').toLowerCase().includes(q),
    );
    if (local.length > 0) {
      this.sugerenciasProducto.set(local.slice(0, 15));
      return;
    }
    if (q.length < 3) {
      this.sugerenciasProducto.set([]);
      return;
    }
    this.api.get<any>('/inventario/productos/buscar', { q }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        const items = Array.isArray(res) ? res : (res?.value ?? []);
        this.sugerenciasProducto.set(items.slice(0, 15));
      },
      error: () => this.sugerenciasProducto.set([]),
    });
  }

  /** Al elegir una sugerencia se agrega la fila directamente (sin botón Buscar) */
  seleccionarSugerencia(event: AutoCompleteSelectEvent): void {
    // PrimeNG entrega el producto en event.value, NO en el evento mismo
    const producto = event?.value as Producto | undefined;
    if (!producto) return;
    this.agregarProductoDirecto(producto);
    this.limpiarAutocomplete();
  }

  /** Limpia el input y las sugerencias tras seleccionar (o con el botón ×) */
  limpiarAutocomplete(): void {
    if (this.limpiandoAutocomplete) return;
    this.limpiandoAutocomplete = true;
    this.qProducto.set('');
    this.sugerenciasProducto.set([]);
    // PrimeNG re-escribe el label del input después de (onSelect): limpiar
    // en el siguiente tick y devolver el foco para poder buscar otro ítem.
    setTimeout(() => {
      this.buscadorProductos?.clear();
      this.qProducto.set('');
      this.sugerenciasProducto.set([]);
      this.buscadorProductos?.inputEL?.nativeElement?.focus?.();
      this.limpiandoAutocomplete = false;
    });
  }

  /** Enter con código escaneado completo (sin elegir sugerencia) */
  onAutocompleteKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter') return;
    const texto = this.qProducto().trim();
    if (texto.length >= 13) {
      this.onBuscarProducto({ target: { value: texto } } as unknown as Event);
    }
  }

  onBuscarProducto(event: Event) {
    const texto = (event.target as HTMLInputElement).value ?? '';
    this.qProducto.set(texto);

    if (texto.length >= 13) {
      this.api.get<any>('/inventario/productos/buscar', { q: texto.trim() }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (res) => {
          const items = Array.isArray(res) ? res : (res?.value ?? []);
          const producto = items.find((p: any) => (p.codbarra ?? '').trim().startsWith(texto.trim()));
          if (producto) {
            this.agregarProductoDirecto(producto);
            this.qProducto.set('');
          } else {
            this.msgs.add({ severity: 'warn', summary: 'No encontrado', detail: 'No se encontro producto con codigo ' + texto });
          }
        },
      });
    }
  }

  private agregarProductoDirecto(p: Producto) {
    const productoId = Number(p.produtoId) || null;
    const tieneRegistro = this.existenciasMap.has(productoId ?? -1);
    const existencia = Number(this.existenciasMap.get(productoId ?? -1) ?? 0);
    const bajoDemanda = this.esBajoDemanda(p);

    if (tieneRegistro && existencia <= 0 && !bajoDemanda) {
      this.msgs.add({ severity: 'warn', summary: 'Sin existencia', detail: p.descripcion + ' no tiene existencia disponible' });
      return;
    }

    const estado = !tieneRegistro
      ? bajoDemanda
        ? 'BAJO_DEMANDA'
        : 'SIN_STOCK'
      : existencia <= 0
        ? bajoDemanda
          ? 'BAJO_DEMANDA'
          : 'AGOTADO'
        : 'ALTA';
    this.agregarFila(p, estado);
  }

  showHelperProductos() {
    this.ref = this.dialogService.open(ProductosHelperList, {
      header: 'Seleccionar un producto',
      width: '50vw',
      modal: true,
      contentStyle: { overflow: 'auto' },
      breakpoints: { '960px': '75vw', '640px': '90vw' },
      templates: { footer: FooterHelper },
    });

    this.ref.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((data: any) => {
      if (data) {
        const productoId = Number(data.produtoId) || null;
        const existencia = Number(this.existenciasMap.get(productoId ?? -1) ?? 0);
        const stockMin = Number(data.stockMinimo ?? 0);
        const bajoDemanda = this.esBajoDemanda(data);
        const estado =
          existencia <= 0
            ? bajoDemanda
              ? 'BAJO_DEMANDA'
              : 'AGOTADO'
            : existencia <= stockMin
              ? 'BAJO'
              : 'ALTA';

        if (estado === 'AGOTADO') {
          this.msgs.add({ severity: 'warn', summary: 'Sin existencia', detail: data.descripcion + ' no tiene existencia disponible' });
          return;
        }

        this.agregarFila(data, estado);
      }
    });
  }

  private agregarFila(p: any, estado: string) {
    const productoId = Number(p.produtoId) || null;
    const row: FilaDet = {
      fila: ++this.contadorFila,
      productoId,
      codbarra: p.codbarra ?? '',
      descripcion: p.descripcion ?? '',
      imagenUrl: this.imagenesMap.get(productoId ?? -1) ?? null,
      estado,
      cantidad: 1,
      precio: Number(p.precioventa) || 0,
      subTotal: Number(p.precioventa) || 0,
      impuestoId: p.impuestoId ?? null,
      descuento: 0,
    };
    this.filas.update((f) => [...f, row]);
    this.recalcularFila(row);
  }

  quitarFila(idx: number) {
    this.filas.update((f) => f.filter((_, i) => i !== idx));
    this.recalcularTotales();
  }

  recalcularFila(row: FilaDet) {
    const cantidad = row.cantidad ?? 0;
    const precio = row.precio ?? 0;
    const bruto = Math.round(cantidad * precio * 100) / 100;
    const brutoDesc = Math.round(bruto * (1 - this.pctDescuento() / 100) * 100) / 100;
    const baseAntes = this.baseImponible(bruto, row.impuestoId);
    const baseDesc = this.baseImponible(brutoDesc, row.impuestoId);
    row.descuento = Math.round((baseAntes - baseDesc) * 100) / 100;
    row.subTotal = this.impuestoIncluido ? Math.round(baseDesc * 100) / 100 : bruto;
    this.filas.update((f) => [...f]);
    this.recalcularTotales();
  }

  recalcularTotales() {
    let bruto = 0;
    let base = 0;
    let descuento = 0;
    let impuesto = 0;
    const pct = this.pctDescuento();
    for (const r of this.filas()) {
      // El bruto se toma de cantidad × precio (no de row.subTotal, que ahora
      // muestra la base descontada para cuadrar con el pie).
      const b = Math.round((r.cantidad ?? 0) * (r.precio ?? 0) * 100) / 100;
      bruto += b;
      if (this.impuestoIncluido) {
        const tasa = this.tasaPorId(r.impuestoId);
        const brutoDesc = Math.round(b * (1 - pct / 100) * 100) / 100;
        const baseLinea = tasa > 0 ? Math.round(brutoDesc / (1 + tasa) * 100) / 100 : brutoDesc;
        const baseAntes = tasa > 0 ? Math.round(b / (1 + tasa) * 100) / 100 : b;
        base += baseLinea;
        descuento += Math.round((baseAntes - baseLinea) * 100) / 100;
        impuesto += Math.round((brutoDesc - baseLinea) * 100) / 100;
      } else {
        descuento += r.descuento ?? 0;
        const baseNeta = b - (r.descuento ?? 0);
        impuesto += Math.round(baseNeta * this.tasaDeLinea(r) * 100) / 100;
      }
    }
    const subTotal = Math.round((this.impuestoIncluido ? base : bruto) * 100) / 100;
    descuento = Math.round(descuento * 100) / 100;
    impuesto = Math.round(impuesto * 100) / 100;
    const total = Math.round(
      (this.impuestoIncluido ? subTotal + impuesto : subTotal + impuesto - descuento) * 100,
    ) / 100;
    this.totales.set({ subTotal, descuento, impuesto, total });
  }

  invalid(ctrl: string): boolean {
    const c = this.form.get(ctrl);
    return !!c && c.invalid && (c.dirty || c.touched);
  }

  getSeverity(estado: string): string {
    switch (estado) {
      case 'ALTA': return 'success';
      case 'BAJO': return 'warn';
      case 'AGOTADO': return 'danger';
      case 'BAJO_DEMANDA': return 'warn';
      case 'SIN_STOCK': return 'info';
      default: return 'secondary';
    }
  }

  moneda(n: number | undefined): string {
    return (n ?? 0).toLocaleString('es-HN', { style: 'currency', currency: 'HNL' });
  }

  /** Zoom de imagen al pasar el mouse (overlay fijo junto al cursor). */
  onImgHover(url: string, event: MouseEvent) {
    this.zoomUrl.set(url);
    this.zoomX.set(event.clientX + 12);
    this.zoomY.set(event.clientY - 100);
    this.zoomVisible.set(true);
  }

  onImgMove(event: MouseEvent) {
    this.zoomX.set(event.clientX + 12);
    this.zoomY.set(event.clientY - 100);
  }

  onImgLeave() {
    this.zoomVisible.set(false);
  }

  volver() {
    this.nav.volver(['/facturacion/cotizaciones']);
  }

  guardar() {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.msgs.add({ severity: 'warn', summary: 'Validacion', detail: 'Complete los campos obligatorios' });
      return;
    }
    const filasArr = this.filas();
    if (filasArr.length === 0) {
      this.msgs.add({ severity: 'warn', summary: 'Validacion', detail: 'Agregue al menos un producto' });
      return;
    }

    const raw = this.form.getRawValue();
    const maeBody = {
      Nombrecliente: raw.Nombrecliente,
      direccion: raw.direccion,
      correo: raw.correo ?? '',
      celular: raw.celular ?? '',
      atendio: raw.atendio,
      gestorId: raw.gestorId,
      descuentoId: raw.descuentoId ?? null,
    };

    this.guardando.set(true);

    if (this.esEdicion() && this.cotizacionId) {
      this.service.updateMae<any>('/facturacion/cotizaciones', this.cotizacionId, maeBody).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => this.guardarDetalles(this.cotizacionId!),
        error: () => {
          this.guardando.set(false);
          this.msgs.add({ severity: 'error', summary: 'Error', detail: 'No se pudo actualizar la cotizacion' });
        },
      });
    } else {
      this.service.createMae<any>('/facturacion/cotizaciones', maeBody).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (res) => {
          const id = res.poscotmaeId;
          this.guardarDetalles(id);
        },
        error: () => {
          this.guardando.set(false);
          this.msgs.add({ severity: 'error', summary: 'Error', detail: 'No se pudo guardar la cotizacion' });
        },
      });
    }
  }

  private guardarDetalles(cotizacionId: number) {
    const filasArr = this.filas();
    const empresaId = this.auth.currentUser()?.empresaId;
    const ruta = '/facturacion/cotizaciones-det';
    const payload = (r: FilaDet) => ({
      poscotmaeId: cotizacionId,
      productoId: r.productoId,
      codbarra: r.codbarra || '',
      cantidad: r.cantidad ?? 0,
      precio: r.precio ?? 0,
      subTotal: r.subTotal,
      descuento: r.descuento ?? 0,
      empresaId,
    });
    const exito = (mensaje: string) => {
      this.guardando.set(false);
      this.msgs.add({ severity: 'success', summary: 'Guardado', detail: mensaje });
      this.volver();
    };

    if (this.esEdicion()) {
      const idsActuales = filasArr
        .map((r) => Number(r.poscotdetId))
        .filter((id) => !!id);
      const idsABorrar = this.detallesCargados().filter((id) => !idsActuales.includes(id));
      const ops: any[] = [
        ...idsABorrar.map((id) => this.service.deleteDet<any>(ruta, id)),
        ...filasArr
          .filter((r) => !!r.poscotdetId)
          // sinContexto: no re-estampa usuarioCreated en el detalle original
          .map((r) =>
            this.service.updateDet<any>(ruta, Number(r.poscotdetId), payload(r), {
              sinContexto: true,
            }),
          ),
        ...filasArr
          .filter((r) => !r.poscotdetId)
          .map((r) => this.service.createDet<any>(ruta, payload(r))),
      ];

      if (ops.length === 0) {
        this.volverConMensaje('Cotizacion #' + cotizacionId + ' actualizada');
        return;
      }

      forkJoin(ops).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: () => {
          this.detallesCargados.set(idsActuales);
          exito('Cotizacion #' + cotizacionId + ' actualizada');
        },
        error: () => {
          this.guardando.set(false);
          this.msgs.add({
            severity: 'error',
            summary: 'Error',
            detail: 'La cabecera se actualizó pero no se pudieron sincronizar los detalles',
          });
        },
      });
      return;
    }

    const detOps = filasArr.map((r) => this.service.createDet<any>(ruta, payload(r)));

    forkJoin(detOps).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => exito('Cotizacion #' + cotizacionId + ' creada'),
      error: () => {
        this.guardando.set(false);
        this.msgs.add({
          severity: 'warn',
          summary: 'Advertencia',
          detail: 'Cotizacion #' + cotizacionId + ' creada, pero fallo el detalle',
        });
        this.volver();
      },
    });
  }

  private volverConMensaje(mensaje: string) {
    this.guardando.set(false);
    this.msgs.add({ severity: 'success', summary: 'Guardado', detail: mensaje });
    this.volver();
  }

  // ==================== PDF / Correo / WhatsApp ====================

  async imprimirPDF(): Promise<void> {
    try {
      const pdfMake = await this.impresion.cargarPdfMake();
      const blob: Blob = await pdfMake.createPdf(this.buildPdfDefinition()).getBlob();
      this.impresion.imprimirBlobEnIframe(blob);
    } catch {
      this.msgs.add({ severity: 'error', summary: 'Error', detail: 'No se pudo generar el PDF' });
    }
  }

  async descargarPDF(): Promise<void> {
    try {
      const pdfMake = await this.impresion.cargarPdfMake();
      const id = this.mae()?.poscotmaeId;
      const nro = id ? String(id).padStart(6, '0') : 'nueva';
      pdfMake.createPdf(this.buildPdfDefinition()).download('cotizacion-' + nro + '.pdf');
    } catch {
      this.msgs.add({ severity: 'error', summary: 'Error', detail: 'No se pudo generar el PDF' });
    }
  }

  async compartir(): Promise<void> {
    try {
      const pdfMake = await this.impresion.cargarPdfMake();
      const id = this.mae()?.poscotmaeId;
      const nro = id ? String(id).padStart(6, '0') : 'nueva';
      const nombre = 'cotizacion-' + nro + '.pdf';
      const texto = 'Cotización #' + nro + ' - ' + this.empresaNombre;

      // pdfmake 0.3: getBlob() devuelve una Promesa (el callback de 0.2 ya no aplica)
      const blob: Blob = await pdfMake.createPdf(this.buildPdfDefinition()).getBlob();
      const file = new File([blob], nombre, { type: 'application/pdf' });

      if (navigator.share && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: 'Cotización #' + nro, text: texto });
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = nombre;
        a.click();
        URL.revokeObjectURL(url);
        const win = window.open('https://wa.me/?text=' + encodeURIComponent(texto), '_blank');
        if (win) {
          this.msgs.add({
            severity: 'info',
            summary: 'PDF descargado',
            detail: 'WhatsApp abierto — adjunte el archivo en el chat',
          });
        } else {
          this.msgs.add({
            severity: 'info',
            summary: 'PDF descargado',
            detail: 'El navegador bloqueó la pestaña de WhatsApp — ábralo manualmente',
          });
        }
      }
    } catch (e: any) {
      if (e?.name !== 'AbortError') {
        this.msgs.add({ severity: 'error', summary: 'Error', detail: 'No se pudo compartir la cotización' });
      }
    }
  }

  abrirDialogCorreo(): void {
    // Prellena el destinatario con el correo del cliente de la cotización
    const correo = this.mae()?.correo || this.form.value.correo || '';
    this.emailDestino.set(correo);
    this.dialogCorreo.set(true);
  }

  correoNro(): string {
    const id = this.mae()?.poscotmaeId;
    return id ? String(id).padStart(6, '0') : 'Nueva';
  }

  correoCliente(): string {
    return this.form.value.Nombrecliente || this.mae()?.Nombrecliente || 'Cliente sin asignar';
  }

  enviarCorreo(): void {
    if (!this.emailValido()) {
      this.msgs.add({ severity: 'warn', summary: 'Correo invalido', detail: 'Ingrese un correo electronico valido' });
      return;
    }
    const emailVal = this.emailDestino().trim();
    const id = this.mae()?.poscotmaeId;
    if (!id) {
      this.msgs.add({ severity: 'warn', summary: 'Sin cotizacion', detail: 'Guarde la cotizacion antes de enviar por correo' });
      return;
    }
    this.guardando.set(true);
    const empresaId = this.auth.currentUser()?.empresaId;
    this.api.post<any>('facturacion/cotizaciones/' + id + '/enviar-correo?empresaId=' + empresaId, { email: emailVal }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res: any) => {
        this.guardando.set(false);
        this.dialogCorreo.set(false);
        this.msgs.add({ severity: 'success', summary: 'Correo enviado', detail: res.message || 'Cotizacion enviada a ' + emailVal });
      },
      error: (err: any) => {
        this.guardando.set(false);
        this.msgs.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'Error al enviar correo' });
      },
    });
  }

  private buildPdfDefinition(): any {
    const maeData = this.mae();
    const filasData = (this.filas() ?? []).filter((f: FilaDet) => f.productoId);
    const totalesData = this.totales() ?? { subTotal: 0, descuento: 0, impuesto: 0, total: 0 };
    // Fecha del sistema de la empresa (tempresas.fechasistema); fallback: fecha local
    const fecha = this.fechaSistema ? new Date(this.fechaSistema) : new Date();
    const dd = String(fecha.getDate()).padStart(2, '0');
    const mm = String(fecha.getMonth() + 1).padStart(2, '0');
    const fechaTxt = `${dd}/${mm}/${fecha.getFullYear()}`;
    const nroTxt = maeData?.poscotmaeId ? String(maeData.poscotmaeId).padStart(6, '0') : 'Nueva';

    const det = this.empresaDet();
    const rtn = det.find((d: any) => d.tipo === 'RTN')?.descripcion || '';
    const dirEmpresa = det.find((d: any) => d.tipo === 'DIRECCION')?.descripcion || '';
    const tel = det.find((d: any) => d.tipo === 'TELEFONO')?.descripcion || '';

    const clienteTxt = maeData?.Nombrecliente || this.form.value.Nombrecliente || '';
    const dirTxt = maeData?.direccion || this.form.value.direccion || '';
    const atendioTxt = maeData?.atendio || this.form.value.atendio || '';
    const gestorId = maeData?.gestorId ?? this.form.value.gestorId;
    const gestorTxt = this.gestores().find((g: any) => g.value === gestorId)?.label || '';
    const esAnulada = maeData?.sn_estadocarrito === 'X';

    return {
      pageSize: 'LETTER',
      pageMargins: [40, 60, 40, 60],
      content: [
        // ── Encabezado: empresa a la izquierda, Cotización/Fecha a la derecha (mismo nivel)
        {
          columns: [
            {
              stack: [
                { text: this.empresaNombre, style: 'empresaNombre' },
                { text: rtn ? 'RTN: ' + rtn : '', style: 'empresaInfo' },
                { text: dirEmpresa, style: 'empresaInfo' },
                { text: tel ? 'Tel: ' + tel : '', style: 'empresaInfo' },
              ].filter((t: any) => t.text),
              alignment: 'left',
            },
            {
              stack: [
                { text: 'Cotización: #' + nroTxt, style: 'docNum' },
                { text: 'Fecha: ' + fechaTxt, style: 'empresaInfo' },
              ],
              alignment: 'right',
            },
          ],
          columnGap: 20,
        },
        { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 532, y2: 0, lineWidth: 1, lineColor: '#e2e8f0' }], margin: [0, 0, 0, 0] },
        ...(esAnulada
          ? [{ text: 'ANULADA', fontSize: 26, bold: true, color: '#dc2626', alignment: 'center', margin: [0, 8, 0, 0] }]
          : []),

        // ── Caja de datos del cliente
        {
          table: {
            widths: ['*'],
            body: [
              [
                {
                  text: [
                    { text: 'Cliente: ', bold: true }, clienteTxt, '\n',
                    { text: 'Dirección: ', bold: true }, dirTxt, '\n',
                    { text: 'Atendió: ', bold: true }, atendioTxt,
                    ...(gestorTxt ? ['\n', { text: 'Gestor: ', bold: true }, gestorTxt] : []),
                  ],
                  margin: [8, 6, 8, 6],
                },
              ],
            ],
          },
          layout: {
            fillColor: '#f8fafc',
            hLineColor: () => '#e2e8f0',
            vLineWidth: () => 0,
            hLineWidth: () => 1,
            paddingLeft: () => 0,
            paddingRight: () => 0,
            paddingTop: () => 0,
            paddingBottom: () => 0,
          },
          margin: [0, 0, 0, 0],
        },

        // ── Detalle de artículos (con descuento por línea)
        {
          table: {
            headerRows: 1,
            widths: ['auto', '*', 'auto', 'auto', 'auto', 'auto'],
            body: [
              [
                { text: 'Cód.', style: 'tableHeader' },
                { text: 'Descripción', style: 'tableHeader' },
                { text: 'Precio', style: 'tableHeader', alignment: 'right' },
                { text: 'Cant.', style: 'tableHeader', alignment: 'right' },
                { text: 'Descuento', style: 'tableHeader', alignment: 'right' },
                { text: 'Subtotal', style: 'tableHeader', alignment: 'right' },
              ],
              ...filasData.map((f: FilaDet) => [
                { text: f.codbarra || '', color: '#64748b' },
                { text: f.descripcion || f.codbarra || '' },
                { text: 'L ' + Number(f.precio).toFixed(2), alignment: 'right' },
                { text: '' + Number(f.cantidad), alignment: 'right' },
                {
                  text: Number(f.descuento) > 0 ? '- L ' + Number(f.descuento).toFixed(2) : '',
                  alignment: 'right',
                  color: '#dc2626',
                },
                { text: 'L ' + Number(f.subTotal).toFixed(2), alignment: 'right' },
              ]),
            ],
          },
          layout: {
            hLineColor: () => '#e2e8f0',
            vLineWidth: () => 0,
            hLineWidth: () => 1,
            paddingLeft: () => 6,
            paddingRight: () => 6,
            paddingTop: () => 4,
            paddingBottom: () => 0,
            fillColor: (i: number) => (i > 0 && i % 2 === 0 ? '#f8fafc' : null),
          },
          margin: [0, 0, 0, 0],
        },

        // ── Totales (GRAN TOTAL resaltado)
        {
          alignment: 'right',
          table: {
            widths: ['auto', 130],
            body: [
              [
                { text: 'Subtotal', bold: true, color: '#475569' },
                { text: 'L ' + Number(totalesData.subTotal).toFixed(2), alignment: 'right' },
              ],
              [
                { text: 'Descuento' + (this.pctDescuento() ? ' (' + this.pctDescuento() + '%)' : ''), bold: true, color: '#475569' },
                { text: '- L ' + Number(totalesData.descuento ?? 0).toFixed(2), alignment: 'right', color: '#dc2626' },
              ],
              [
                { text: 'ISV 15%', bold: true, color: '#475569' },
                { text: 'L ' + Number(totalesData.impuesto).toFixed(2), alignment: 'right' },
              ],
              [
                { text: 'GRAN TOTAL', bold: true, color: '#1e293b' },
                {
                  text: 'L ' + Number(totalesData.total).toFixed(2),
                  alignment: 'right',
                  bold: true,
                  color: '#1e293b',
                  fontSize: 13,
                },
              ],
            ],
          },
          layout: {
            hLineColor: () => '#e2e8f0',
            vLineWidth: () => 0,
            hLineWidth: () => 1,
            paddingLeft: () => 8,
            paddingRight: () => 8,
            paddingTop: () => 4,
            paddingBottom: () => 0,
          },
        },

        // ── Pie
        { text: 'Gracias por su preferencia', style: 'pieGracias', margin: [0, 0, 0, 2] },
        {
          text: 'Cotización válida por 15 días a partir de la fecha de emisión. Precios en Lempiras (HNL).',
          style: 'pieInfo',
        },
      ],
      styles: {
        empresaNombre: { fontSize: 15, bold: true, color: '#1e293b' },
        empresaInfo: { fontSize: 9, color: '#475569' },
        docNum: { fontSize: 12, bold: true, color: '#1e293b' },
        tableHeader: { bold: true, fontSize: 9, color: '#1e293b' },
        pieGracias: { fontSize: 11, bold: true, color: '#1e293b', alignment: 'center' },
        pieInfo: { fontSize: 8, color: '#64748b', alignment: 'center' },
      },
      defaultStyle: { fontSize: 10 },
    };
  }
}




