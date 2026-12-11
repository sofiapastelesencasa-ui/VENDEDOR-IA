import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  Image as ImageIcon,
  Pencil,
  Plus,
  Save,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  MEDIA_PURPOSE_LABELS,
  MEDIA_PURPOSE_LIST,
  type MediaPurpose,
  type PlatformSettings,
  type ProductMediaRecord,
  type ProductPriceRecord,
  type ProductSheet,
} from '../../shared/types.ts';
import {
  COUNTRY_CATALOG,
  getCurrencyWords,
  getPriceVerificationStatus,
  isAmbiguousCurrencySymbol,
} from '../../shared/countries.ts';
import {
  activateProduct,
  createProduct,
  deleteProductMedia,
  deleteProductPrice,
  reorderProductMedia,
  saveProductPrice,
  updateProduct,
  updateProductMedia,
  updateProductPrice,
  uploadProductMedia,
} from '../lib/apiClient.ts';

interface ProductsViewProps {
  products: ProductSheet[];
  productPrices: ProductPriceRecord[];
  productMedia: ProductMediaRecord[];
  settings?: PlatformSettings | null;
  onRefresh: () => Promise<void>;
  onEditingChange?: (editing: boolean) => void;
}

interface ProductFormState {
  name: string;
  isActive: boolean;
  description: string;
  priceText: string;
  previousPriceText: string;
  currency: string;
  benefitsText: string;
  featuresText: string;
  courseContent: string;
  modulesText: string;
  bonusesText: string;
  guarantee: string;
  targetAudience: string;
  faqText: string;
  objectionsText: string;
  testimonialsText: string;
  activePromotions: string;
  affiliateLink: string;
  extraInfo: string;
}

const EMPTY_FORM: ProductFormState = {
  name: '',
  isActive: false,
  description: '',
  priceText: '',
  previousPriceText: '',
  currency: '',
  benefitsText: '',
  featuresText: '',
  courseContent: '',
  modulesText: '',
  bonusesText: '',
  guarantee: '',
  targetAudience: '',
  faqText: '',
  objectionsText: '',
  testimonialsText: '',
  activePromotions: '',
  affiliateLink: '',
  extraInfo: '',
};

const FIELD_DEFS: Array<{
  key: keyof Omit<ProductFormState, 'isActive'>;
  label: string;
  placeholder: string;
  multiline?: boolean;
  mono?: boolean;
  hint?: string;
}> = [
  {
    key: 'name',
    label: 'Nombre del producto (name)',
    placeholder: 'Ej. Curso de postres en vaso',
  },
  {
    key: 'currency',
    label: 'Moneda (currency)',
    placeholder: 'Pendiente — ej. USD, MXN, COP, EUR',
    mono: true,
  },
  {
    key: 'priceText',
    label: 'Precio actual numérico (price)',
    placeholder: 'Pendiente — ej. 39',
    mono: true,
    hint: 'La IA solo puede mencionar exactamente este precio.',
  },
  {
    key: 'previousPriceText',
    label: 'Precio anterior numérico (previous_price)',
    placeholder: 'Pendiente — ej. 79',
    mono: true,
  },
  {
    key: 'affiliateLink',
    label: 'Enlace de afiliado de Hotmart (affiliate_link)',
    placeholder: 'Pendiente — ej. https://go.hotmart.com/...',
    mono: true,
    hint: 'El validador bloquea cualquier enlace que no coincida con este campo.',
  },
  {
    key: 'description',
    label: 'Descripción general (description)',
    placeholder: 'Pendiente — qué es el curso y qué problema resuelve.',
    multiline: true,
  },
  {
    key: 'benefitsText',
    label: 'Beneficios principales (benefits — uno por línea)',
    placeholder: 'Pendiente — un beneficio por línea.',
    multiline: true,
  },
  {
    key: 'featuresText',
    label: 'Características del producto (features — una por línea)',
    placeholder: 'Pendiente — ej. Acceso de por vida, formato video HD.',
    multiline: true,
  },
  {
    key: 'courseContent',
    label: 'Resumen del contenido del curso (course_content)',
    placeholder: 'Pendiente — descripción general del temario.',
    multiline: true,
  },
  {
    key: 'modulesText',
    label: 'Módulos del curso (modules — uno por línea)',
    placeholder: 'Pendiente — listado de módulos y clases incluidas.',
    multiline: true,
  },
  {
    key: 'bonusesText',
    label: 'Bonos incluidos (bonuses — uno por línea)',
    placeholder: 'Pendiente — recetarios extra, plantillas de costos, comunidad, etc.',
    multiline: true,
  },
  {
    key: 'guarantee',
    label: 'Garantía (guarantee)',
    placeholder: 'Pendiente — ej. 7 días de garantía incondicional en Hotmart.',
    multiline: true,
  },
  {
    key: 'targetAudience',
    label: 'Público objetivo (target_audience)',
    placeholder: 'Pendiente — para quién está pensado (principiantes, emprendedores, etc.).',
    multiline: true,
  },
  {
    key: 'faqText',
    label: 'Preguntas frecuentes (faq — una por línea)',
    placeholder: 'Pendiente — dudas comunes sobre acceso, formato, certificado, pagos.',
    multiline: true,
  },
  {
    key: 'objectionsText',
    label: 'Objeciones habituales (objections — una por línea)',
    placeholder: 'Pendiente — ej. "No tengo experiencia" -> respuesta sugerida.',
    multiline: true,
  },
  {
    key: 'testimonialsText',
    label: 'Testimonios autorizados (testimonials — uno por línea)',
    placeholder: 'Pendiente — solo testimonios reales verificados.',
    multiline: true,
  },
  {
    key: 'activePromotions',
    label: 'Promociones vigentes (active_promotions)',
    placeholder: 'Pendiente — descuentos o condiciones activas reales.',
    multiline: true,
  },
  {
    key: 'extraInfo',
    label: 'Información adicional (extra_info)',
    placeholder: 'Pendiente — notas de soporte, métodos de pago aceptados, acceso.',
    multiline: true,
  },
];

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseOptionalNumeric(text: string): number | null {
  const cleaned = text.replace(',', '.').trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function productToForm(p: ProductSheet): ProductFormState {
  return {
    name: p.name || '',
    isActive: Boolean(p.isActive),
    description: p.description || '',
    priceText: p.price !== null && Number.isFinite(p.price) ? String(p.price) : '',
    previousPriceText:
      p.previousPrice !== null && Number.isFinite(p.previousPrice)
        ? String(p.previousPrice)
        : '',
    currency: p.currency || '',
    benefitsText: (p.benefits || []).join('\n'),
    featuresText: (p.features || []).join('\n'),
    courseContent: p.courseContent || '',
    modulesText: (p.modules || []).join('\n'),
    bonusesText: (p.bonuses || []).join('\n'),
    guarantee: p.guarantee || '',
    targetAudience: p.targetAudience || '',
    faqText: (p.faq || []).join('\n'),
    objectionsText: (p.objections || []).join('\n'),
    testimonialsText: (p.testimonials || []).join('\n'),
    activePromotions: p.activePromotions || '',
    affiliateLink: p.affiliateLink || '',
    extraInfo: p.extraInfo || '',
  };
}

function formsEqual(a: ProductFormState, b: ProductFormState): boolean {
  return (Object.keys(EMPTY_FORM) as Array<keyof ProductFormState>).every((k) => a[k] === b[k]);
}

function countPendingFields(p: ProductSheet): number {
  const checks = [
    p.name.trim(),
    p.currency.trim(),
    p.price !== null ? String(p.price) : '',
    p.previousPrice !== null ? String(p.previousPrice) : '',
    p.affiliateLink.trim(),
    p.description.trim(),
    (p.benefits || []).length ? 'ok' : '',
    (p.features || []).length ? 'ok' : '',
    p.courseContent.trim(),
    (p.modules || []).length ? 'ok' : '',
    (p.bonuses || []).length ? 'ok' : '',
    p.guarantee.trim(),
    p.targetAudience.trim(),
    (p.faq || []).length ? 'ok' : '',
    (p.objections || []).length ? 'ok' : '',
    (p.testimonials || []).length ? 'ok' : '',
    p.activePromotions.trim(),
    p.extraInfo.trim(),
  ];
  return checks.filter((v) => !v).length;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const idx = result.indexOf('base64,');
      resolve(idx >= 0 ? result.slice(idx + 7) : result);
    };
    reader.onerror = () => reject(new Error('No se pudo leer el archivo seleccionado.'));
    reader.readAsDataURL(file);
  });
}

const DEFAULT_WHEN_TO_SEND: Record<MediaPurpose, string> = {
  portada: 'Al presentar el curso por primera vez o cuando pidan información general.',
  postres: 'Cuando el cliente pida ver cómo quedan los postres o ejemplos de recetas.',
  bonos: 'Cuando pregunten qué incluye el curso o duden por el precio.',
  garantia: 'Se envía automáticamente después de presentar los 7 días de garantía en el mensaje de precio/promoción, y si preguntan por la garantía o si es confiable.',
  certificado: 'Solo cuando pregunten expresamente por el certificado del curso.',
  clases_en_vivo: 'Cuando pregunten por acompañamiento o clases grabadas / en vivo.',
  enlace: 'Se envía automáticamente como encabezado del botón "Inscribirme ahora" al pasar el enlace de inscripción (sin contar para el límite de 3 imágenes).',
  otro: 'Cuando aporte claridad a la duda específica del cliente.',
};

function todayDateInput(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isoToDateInput(iso?: string): string {
  if (!iso || !iso.trim()) return todayDateInput();
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return todayDateInput();
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export const ProductsView: React.FC<ProductsViewProps> = ({
  products,
  productPrices,
  productMedia,
  settings,
  onRefresh,
  onEditingChange,
}) => {
  const mainProductId = settings?.activeProductId || null;
  const activeProductsCount = useMemo(
    () => products.filter((p) => p.isActive).length,
    [products],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [productSubTab, setProductSubTab] = useState<'ficha' | 'precios' | 'imagenes'>('ficha');

  // Isolated draft state vs server baseline snapshot
  const [draft, setDraft] = useState<ProductFormState>(EMPTY_FORM);
  const [baseline, setBaseline] = useState<ProductFormState>(EMPTY_FORM);
  const initializedKeyRef = useRef<string | null>(null);
  const draftRef = useRef<ProductFormState>(EMPTY_FORM);
  draftRef.current = draft;

  const [isFocusedInForm, setIsFocusedInForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [activating, setActivating] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Country pricing ("Precios por país") state
  const [editingPriceId, setEditingPriceId] = useState<string | null>(null);
  const [priceCountryChoice, setPriceCountryChoice] = useState<string>('MX');
  const [priceCountryCode, setPriceCountryCode] = useState<string>('MX');
  const [priceCountryName, setPriceCountryName] = useState<string>('México');
  const [priceCurrency, setPriceCurrency] = useState<string>('MXN');
  const [priceAmountText, setPriceAmountText] = useState<string>('');
  const [priceDisplayText, setPriceDisplayText] = useState<string>('');
  const [priceVerifiedDate, setPriceVerifiedDate] = useState<string>(todayDateInput());
  const [savingPrice, setSavingPrice] = useState(false);
  const [busyPriceId, setBusyPriceId] = useState<string | null>(null);
  const [priceFeedback, setPriceFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null,
  );

  // Media upload & editing state
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPreviewUrl, setUploadPreviewUrl] = useState<string | null>(null);
  const [uploadPurpose, setUploadPurpose] = useState<MediaPurpose>('portada');
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadWhenToSend, setUploadWhenToSend] = useState(DEFAULT_WHEN_TO_SEND.portada);
  const [uploadIsActive, setUploadIsActive] = useState(true);
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const [mediaFeedback, setMediaFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [editingMediaId, setEditingMediaId] = useState<string | null>(null);
  const [editMediaDraft, setEditMediaDraft] = useState<{
    purpose: MediaPurpose;
    title: string;
    caption: string;
    whenToSend: string;
    isActive: boolean;
  } | null>(null);
  const [busyMediaId, setBusyMediaId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectedProductMedia = useMemo(() => {
    if (!selectedId || isCreatingNew) return [];
    return productMedia
      .filter((m) => m.productId === selectedId)
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }, [productMedia, selectedId, isCreatingNew]);

  const selectedProductPrices = useMemo(() => {
    if (!selectedId || isCreatingNew) return [];
    return productPrices
      .filter((pp) => pp.productId === selectedId)
      .slice()
      .sort((a, b) => a.countryName.localeCompare(b.countryName, 'es'));
  }, [productPrices, selectedId, isCreatingNew]);

  const stalePricesCount = useMemo(
    () =>
      selectedProductPrices.filter((pp) => getPriceVerificationStatus(pp.verifiedAt, 30).isStale)
        .length,
    [selectedProductPrices],
  );

  const isDirty = useMemo(() => !formsEqual(draft, baseline), [draft, baseline]);

  // Notify parent when editing or having unsaved changes so background polling pauses
  useEffect(() => {
    onEditingChange?.(isDirty || isFocusedInForm || editingPriceId !== null);
  }, [isDirty, isFocusedInForm, editingPriceId, onEditingChange]);

  useEffect(() => {
    return () => {
      onEditingChange?.(false);
    };
  }, [onEditingChange]);

  // Auto-select a product only if nothing is selected and not creating new
  useEffect(() => {
    if (isCreatingNew) return;
    if (products.length > 0 && (!selectedId || !products.some((p) => p.id === selectedId))) {
      const preferred = products.find((p) => p.isActive) || products[0];
      setSelectedId(preferred.id);
    }
  }, [products, selectedId, isCreatingNew]);

  // Initialize draft ONLY when the selected product id (or new-product mode) changes,
  // never on background refreshes or re-renders while editing the same product.
  useEffect(() => {
    const targetKey = isCreatingNew ? '__NEW__' : selectedId;
    if (!targetKey || targetKey === initializedKeyRef.current) {
      return;
    }

    if (isCreatingNew) {
      const initial = { ...EMPTY_FORM, isActive: products.length === 0 };
      setDraft(initial);
      setBaseline(initial);
      initializedKeyRef.current = '__NEW__';
      return;
    }

    const found = products.find((p) => p.id === selectedId);
    if (found) {
      const initial = productToForm(found);
      setDraft(initial);
      setBaseline(initial);
      initializedKeyRef.current = found.id;
    }
  }, [selectedId, isCreatingNew, products]);

  const pendingFieldCount = FIELD_DEFS.filter((f) => !draft[f.key]?.trim()).length;

  const updateDraftField = (key: keyof Omit<ProductFormState, 'isActive'>, value: string) => {
    setFeedback((prev) => (prev?.type === 'ok' ? null : prev));
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const resetPriceForm = () => {
    setEditingPriceId(null);
    setPriceCountryChoice('MX');
    setPriceCountryCode('MX');
    setPriceCountryName('México');
    setPriceCurrency('MXN');
    setPriceAmountText('');
    setPriceDisplayText('');
    setPriceVerifiedDate(todayDateInput());
  };

  const handleStartNew = () => {
    setFeedback(null);
    setMediaFeedback(null);
    setPriceFeedback(null);
    resetPriceForm();
    setProductSubTab('ficha');
    initializedKeyRef.current = null;
    setIsCreatingNew(true);
    setSelectedId(null);
  };

  const handleSelectProduct = (id: string) => {
    if (id === selectedId && !isCreatingNew) return;
    setFeedback(null);
    setMediaFeedback(null);
    setPriceFeedback(null);
    resetPriceForm();
    setEditingMediaId(null);
    setEditMediaDraft(null);
    initializedKeyRef.current = null;
    setIsCreatingNew(false);
    setSelectedId(id);
  };

  const handleCountryPresetChange = (val: string) => {
    setPriceCountryChoice(val);
    if (val === '__OTHER__') {
      setPriceCountryCode('');
      setPriceCountryName('');
      setPriceCurrency('');
      return;
    }
    const found = COUNTRY_CATALOG.find((c) => c.code === val);
    if (found) {
      setPriceCountryCode(found.code);
      setPriceCountryName(found.name);
      setPriceCurrency(found.defaultCurrency);
    }
  };

  const handleEditPrice = (item: ProductPriceRecord) => {
    setPriceFeedback(null);
    setEditingPriceId(item.id);
    const inCatalog = COUNTRY_CATALOG.some((c) => c.code === item.countryCode.toUpperCase());
    setPriceCountryChoice(inCatalog ? item.countryCode.toUpperCase() : '__OTHER__');
    setPriceCountryCode(item.countryCode);
    setPriceCountryName(item.countryName);
    setPriceCurrency(item.currency);
    setPriceAmountText(
      item.amount !== null && Number.isFinite(item.amount) ? String(item.amount) : '',
    );
    setPriceDisplayText(item.displayText);
    setPriceVerifiedDate(isoToDateInput(item.verifiedAt));
  };

  const handleSavePrice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || isCreatingNew) return;

    const code = priceCountryCode.trim().toUpperCase();
    const name = priceCountryName.trim();
    const currency = priceCurrency.trim().toUpperCase();
    const displayText = priceDisplayText.trim();

    if (!code || !name || !currency || !displayText) {
      setPriceFeedback({
        type: 'err',
        text: 'Completa el código de país, nombre del país, moneda y texto mostrado exacto (display_text).',
      });
      return;
    }

    const parsedAmount = priceAmountText.trim() ? parseOptionalNumeric(priceAmountText) : null;
    if (priceAmountText.trim() && parsedAmount === null) {
      setPriceFeedback({
        type: 'err',
        text: 'El campo numérico amount debe ser un número válido o quedar vacío.',
      });
      return;
    }

    const verifiedIso = priceVerifiedDate.trim()
      ? new Date(`${priceVerifiedDate.trim()}T12:00:00Z`).toISOString()
      : new Date().toISOString();

    setSavingPrice(true);
    setPriceFeedback(null);
    try {
      const payload = {
        countryCode: code,
        countryName: name,
        currency,
        amount: parsedAmount,
        displayText,
        verifiedAt: verifiedIso,
      };
      if (editingPriceId) {
        await updateProductPrice(selectedId, editingPriceId, payload);
      } else {
        await saveProductPrice(selectedId, payload);
      }
      resetPriceForm();
      await onRefresh();
      setPriceFeedback({
        type: 'ok',
        text: `Precio para ${name} (${code}) guardado correctamente en product_prices.`,
      });
    } catch (err) {
      setPriceFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error guardando precio por país.',
      });
    } finally {
      setSavingPrice(false);
    }
  };

  const handleVerifyPriceToday = async (item: ProductPriceRecord) => {
    if (!selectedId) return;
    setBusyPriceId(item.id);
    setPriceFeedback(null);
    try {
      await updateProductPrice(selectedId, item.id, {
        countryCode: item.countryCode,
        countryName: item.countryName,
        currency: item.currency,
        amount: item.amount,
        displayText: item.displayText,
        verifiedAt: new Date().toISOString(),
      });
      await onRefresh();
      setPriceFeedback({
        type: 'ok',
        text: `Verificación actualizada hoy para ${item.countryName}.`,
      });
    } catch (err) {
      setPriceFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error actualizando fecha de verificación.',
      });
    } finally {
      setBusyPriceId(null);
    }
  };

  const handleDeletePrice = async (item: ProductPriceRecord) => {
    if (!selectedId) return;
    setBusyPriceId(item.id);
    setPriceFeedback(null);
    try {
      await deleteProductPrice(selectedId, item.id, item.countryCode);
      if (editingPriceId === item.id) {
        resetPriceForm();
      }
      await onRefresh();
      setPriceFeedback({
        type: 'ok',
        text: `Precio de ${item.countryName} eliminado.`,
      });
    } catch (err) {
      setPriceFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error eliminando precio.',
      });
    } finally {
      setBusyPriceId(null);
    }
  };

  const handleFilePicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] || null;
    setMediaFeedback(null);
    if (!file) {
      setUploadFile(null);
      setUploadPreviewUrl(null);
      return;
    }

    const isAllowedType = file.type === 'image/jpeg' || file.type === 'image/png';
    if (!isAllowedType) {
      setMediaFeedback({
        type: 'err',
        text: 'Formato no permitido. Solo puedes subir imágenes JPG o PNG.',
      });
      e.target.value = '';
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      setMediaFeedback({
        type: 'err',
        text: 'La imagen pesa más de 5 MB. Elige un archivo JPG o PNG de máximo 5 MB.',
      });
      e.target.value = '';
      return;
    }

    if (uploadPreviewUrl) {
      URL.revokeObjectURL(uploadPreviewUrl);
    }
    setUploadFile(file);
    setUploadPreviewUrl(URL.createObjectURL(file));
    if (!uploadTitle.trim()) {
      setUploadTitle(file.name.replace(/\.[^.]+$/, ''));
    }
  };

  const handleUploadMedia = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedId || isCreatingNew) return;
    if (!uploadFile) {
      setMediaFeedback({ type: 'err', text: 'Selecciona una imagen JPG o PNG primero.' });
      return;
    }
    if (!uploadTitle.trim()) {
      setMediaFeedback({ type: 'err', text: 'Escribe un título descriptivo para la imagen.' });
      return;
    }

    setUploadingMedia(true);
    setMediaFeedback(null);
    try {
      const base64Data = await readFileAsBase64(uploadFile);
      await uploadProductMedia(selectedId, {
        fileName: uploadFile.name,
        mimeType: uploadFile.type,
        base64Data,
        purpose: uploadPurpose,
        title: uploadTitle.trim(),
        caption: uploadCaption.trim(),
        whenToSend: uploadWhenToSend.trim(),
        isActive: uploadIsActive,
      });

      if (uploadPreviewUrl) URL.revokeObjectURL(uploadPreviewUrl);
      setUploadFile(null);
      setUploadPreviewUrl(null);
      setUploadTitle('');
      setUploadCaption('');
      setUploadWhenToSend(DEFAULT_WHEN_TO_SEND[uploadPurpose]);
      if (fileInputRef.current) fileInputRef.current.value = '';
      await onRefresh();
      setMediaFeedback({
        type: 'ok',
        text: 'Imagen subida a Supabase Storage (product-media) y guardada en product_media.',
      });
    } catch (err) {
      setMediaFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error subiendo imagen.',
      });
    } finally {
      setUploadingMedia(false);
    }
  };

  const handleToggleMediaActive = async (item: ProductMediaRecord) => {
    setBusyMediaId(item.id);
    setMediaFeedback(null);
    try {
      await updateProductMedia(item.id, { isActive: !item.isActive });
      await onRefresh();
    } catch (err) {
      setMediaFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo cambiar el estado de la imagen.',
      });
    } finally {
      setBusyMediaId(null);
    }
  };

  const handleSaveMediaEdit = async (mediaId: string) => {
    if (!editMediaDraft) return;
    if (!editMediaDraft.title.trim()) {
      setMediaFeedback({ type: 'err', text: 'El título de la imagen es obligatorio.' });
      return;
    }
    setBusyMediaId(mediaId);
    setMediaFeedback(null);
    try {
      await updateProductMedia(mediaId, {
        purpose: editMediaDraft.purpose,
        title: editMediaDraft.title.trim(),
        caption: editMediaDraft.caption.trim(),
        whenToSend: editMediaDraft.whenToSend.trim(),
        isActive: editMediaDraft.isActive,
      });
      setEditingMediaId(null);
      setEditMediaDraft(null);
      await onRefresh();
      setMediaFeedback({ type: 'ok', text: 'Imagen actualizada en product_media.' });
    } catch (err) {
      setMediaFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error guardando edición de imagen.',
      });
    } finally {
      setBusyMediaId(null);
    }
  };

  const handleMoveMedia = async (index: number, direction: -1 | 1) => {
    if (!selectedId) return;
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= selectedProductMedia.length) return;
    const nextOrder = [...selectedProductMedia];
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIdx, 0, moved);

    setBusyMediaId(moved.id);
    setMediaFeedback(null);
    try {
      await reorderProductMedia(
        selectedId,
        nextOrder.map((m) => m.id),
      );
      await onRefresh();
    } catch (err) {
      setMediaFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error reordenando imágenes.',
      });
    } finally {
      setBusyMediaId(null);
    }
  };

  const handleDeleteMedia = async (mediaId: string) => {
    setBusyMediaId(mediaId);
    setMediaFeedback(null);
    try {
      await deleteProductMedia(mediaId);
      if (editingMediaId === mediaId) {
        setEditingMediaId(null);
        setEditMediaDraft(null);
      }
      await onRefresh();
      setMediaFeedback({ type: 'ok', text: 'Imagen eliminada.' });
    } catch (err) {
      setMediaFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'No se pudo eliminar la imagen.',
      });
    } finally {
      setBusyMediaId(null);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const submittedDraft = draftRef.current;

    if (!submittedDraft.name.trim()) {
      setFeedback({ type: 'err', text: 'El nombre del producto es obligatorio.' });
      return;
    }
    if (submittedDraft.priceText.trim() && parseOptionalNumeric(submittedDraft.priceText) === null) {
      setFeedback({ type: 'err', text: 'El campo price debe ser un número válido o quedar vacío.' });
      return;
    }
    if (
      submittedDraft.previousPriceText.trim() &&
      parseOptionalNumeric(submittedDraft.previousPriceText) === null
    ) {
      setFeedback({
        type: 'err',
        text: 'El campo previous_price debe ser un número válido o quedar vacío.',
      });
      return;
    }

    const payload: Omit<ProductSheet, 'id' | 'createdAt' | 'updatedAt'> = {
      name: submittedDraft.name.trim(),
      isActive: submittedDraft.isActive,
      description: submittedDraft.description,
      price: parseOptionalNumeric(submittedDraft.priceText),
      previousPrice: parseOptionalNumeric(submittedDraft.previousPriceText),
      currency: submittedDraft.currency.trim(),
      benefits: splitLines(submittedDraft.benefitsText),
      features: splitLines(submittedDraft.featuresText),
      courseContent: submittedDraft.courseContent,
      modules: splitLines(submittedDraft.modulesText),
      bonuses: splitLines(submittedDraft.bonusesText),
      guarantee: submittedDraft.guarantee,
      targetAudience: submittedDraft.targetAudience,
      faq: splitLines(submittedDraft.faqText),
      objections: splitLines(submittedDraft.objectionsText),
      testimonials: splitLines(submittedDraft.testimonialsText),
      activePromotions: submittedDraft.activePromotions,
      affiliateLink: submittedDraft.affiliateLink.trim(),
      extraInfo: submittedDraft.extraInfo,
    };

    setSaving(true);
    setFeedback(null);
    try {
      let savedProduct: ProductSheet;
      if (isCreatingNew || !selectedId) {
        savedProduct = await createProduct(payload);
        initializedKeyRef.current = savedProduct.id;
        setIsCreatingNew(false);
        setSelectedId(savedProduct.id);
      } else {
        savedProduct = await updateProduct(selectedId, payload);
        initializedKeyRef.current = savedProduct.id;
      }

      const savedForm = productToForm(savedProduct);
      setBaseline(savedForm);
      // Only overwrite draft with normalized savedForm if user hasn't kept typing mid-request
      if (formsEqual(draftRef.current, submittedDraft)) {
        setDraft(savedForm);
      }

      await onRefresh();
      setFeedback({
        type: 'ok',
        text: 'Cambios guardados correctamente en Supabase PostgreSQL.',
      });
    } catch (err) {
      // Never clear draft on error — keep all typed/pasted text intact
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al guardar los cambios.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleActivate = async () => {
    if (!selectedId || isCreatingNew) return;
    setActivating(true);
    setFeedback(null);
    try {
      await activateProduct(selectedId);
      setDraft((prev) => ({ ...prev, isActive: true }));
      setBaseline((prev) => ({ ...prev, isActive: true }));
      await onRefresh();
      setFeedback({ type: 'ok', text: 'Producto marcado como activo para WhatsApp y Simulador.' });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Error al activar el producto.',
      });
    } finally {
      setActivating(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <aside className="lg:col-span-4 bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Catálogo de fichas</h2>
            <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
              {products.length} {products.length === 1 ? 'producto' : 'productos'} · {activeProductsCount}{' '}
              {activeProductsCount === 1 ? 'activo' : 'activos'}
            </p>
          </div>
          <button
            type="button"
            onClick={handleStartNew}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            Nuevo producto
          </button>
        </div>

        <div className="divide-y divide-slate-100">
          {products.length === 0 && (
            <div className="p-6 text-sm text-slate-500">
              No hay productos registrados todavía.
            </div>
          )}
          {products.map((product) => {
            const isSelected = !isCreatingNew && product.id === selectedId;
            const isMainProduct = product.isActive && product.id === mainProductId;
            const emptyCount = countPendingFields(product);

            return (
              <button
                key={product.id}
                type="button"
                onClick={() => handleSelectProduct(product.id)}
                className={`w-full text-left p-4 transition-colors ${
                  isSelected ? 'bg-slate-50' : 'hover:bg-slate-50/70'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <p className="text-sm font-semibold text-slate-900 leading-snug">
                    {product.name}
                  </p>
                  <div className="flex items-center gap-2 whitespace-nowrap shrink-0 text-xs font-medium">
                    {isMainProduct && (
                      <span className="text-indigo-700">Principal</span>
                    )}
                    <span className={product.isActive ? 'text-emerald-700' : 'text-slate-400'}>
                      {product.isActive ? 'Activo' : 'Inactivo'}
                    </span>
                  </div>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
                  <span>
                    {product.price !== null
                      ? `${product.price}${product.currency ? ` ${product.currency}` : ''}`
                      : 'Precio pendiente'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className={emptyCount > 0 ? 'text-amber-700' : 'text-emerald-700'}>
                    {emptyCount > 0 ? `${emptyCount} campos pendientes` : 'Ficha completa'}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      <section className="lg:col-span-8 bg-white border border-slate-200 rounded-xl overflow-hidden">
        {!isCreatingNew && selectedId && (
          <div className="px-5 pt-3 border-b border-slate-200 bg-slate-50/60 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setProductSubTab('ficha')}
              className={`px-3.5 py-2 text-xs font-medium rounded-t-lg border-b-2 transition-colors ${
                productSubTab === 'ficha'
                  ? 'border-emerald-700 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              Ficha del producto
            </button>
            <button
              type="button"
              onClick={() => setProductSubTab('precios')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-t-lg border-b-2 transition-colors ${
                productSubTab === 'precios'
                  ? 'border-emerald-700 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Globe className="w-3.5 h-3.5" />
              Precios por país ({selectedProductPrices.length})
              {stalePricesCount > 0 && (
                <AlertTriangle
                  className="w-3.5 h-3.5 text-amber-600"
                  aria-label="Precios con más de 30 días sin verificar"
                />
              )}
            </button>
            <button
              type="button"
              onClick={() => setProductSubTab('imagenes')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-t-lg border-b-2 transition-colors ${
                productSubTab === 'imagenes'
                  ? 'border-emerald-700 text-emerald-800 bg-white'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <ImageIcon className="w-3.5 h-3.5" />
              Imágenes ({selectedProductMedia.length})
            </button>
          </div>
        )}

        {(productSubTab === 'ficha' || isCreatingNew || !selectedId) && (
          <form
            onSubmit={handleSave}
            onFocusCapture={() => setIsFocusedInForm(true)}
            onBlurCapture={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsFocusedInForm(false);
              }
            }}
          >
            <div className="p-5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  {isCreatingNew ? 'Nueva ficha de producto' : draft.name || 'Editar ficha'}
                </h2>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 tabular-nums">
                  <span>
                    {pendingFieldCount > 0
                      ? `${pendingFieldCount} campos pendientes de completar`
                      : 'Todos los campos completados'}
                  </span>
                  <span aria-hidden="true">·</span>
                  {isDirty ? (
                    <span className="font-semibold text-amber-700">Cambios sin guardar</span>
                  ) : (
                    <span className="text-slate-500">Sin cambios pendientes</span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                {!isCreatingNew && selectedId && (!draft.isActive || selectedId !== mainProductId) && (
                  <button
                    type="button"
                    onClick={handleActivate}
                    disabled={activating}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border border-slate-300 text-slate-700 bg-white rounded-lg hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    <Check className="w-3.5 h-3.5" />
                    {activating
                      ? 'Activando...'
                      : draft.isActive
                        ? 'Fijar como principal'
                        : 'Activar como principal'}
                  </button>
                )}
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  {saving ? 'Guardando...' : 'Guardar cambios'}
                </button>
              </div>
            </div>

            {feedback && (
              <div
                className={`mx-5 mt-4 p-3 rounded-lg border text-xs flex items-center gap-2 ${
                  feedback.type === 'ok'
                    ? 'bg-emerald-50/60 border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {feedback.type === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                )}
                <span>{feedback.text}</span>
              </div>
            )}

            <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="md:col-span-2 p-3.5 rounded-xl border border-slate-200 bg-slate-50/60 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div>
                  <label
                    htmlFor="field-isActive"
                    className="text-xs font-semibold text-slate-800 block"
                  >
                    Estado en catálogo multi-producto
                  </label>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Puedes tener varios cursos activos al mismo tiempo; la IA identificará cuál le interesa a cada cliente sin mezclar fichas.
                  </p>
                </div>
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer shrink-0">
                  <input
                    id="field-isActive"
                    type="checkbox"
                    checked={draft.isActive}
                    onChange={(e) => {
                      const nextVal = e.target.checked;
                      setFeedback((prev) => (prev?.type === 'ok' ? null : prev));
                      setDraft((prev) => ({ ...prev, isActive: nextVal }));
                    }}
                    className="w-4 h-4 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
                  />
                  <span>{draft.isActive ? 'Activo en catálogo' : 'Inactivo (oculto a IA)'}</span>
                </label>
              </div>
              {FIELD_DEFS.map((field) => {
                const value = draft[field.key] || '';
                const isPending = !value.trim();
                const spanFull = field.multiline || field.key === 'affiliateLink';

                return (
                  <div key={field.key} className={spanFull ? 'md:col-span-2' : ''}>
                    <div className="flex items-baseline justify-between gap-2 mb-1.5">
                      <label
                        htmlFor={`field-${field.key}`}
                        className="text-xs font-semibold text-slate-800"
                      >
                        {field.label}
                      </label>
                      <span className={`text-xs ${isPending ? 'text-amber-700' : 'text-slate-400'}`}>
                        {isPending ? 'Pendiente' : 'Cargado'}
                      </span>
                    </div>

                    {field.multiline ? (
                      <textarea
                        id={`field-${field.key}`}
                        rows={4}
                        value={value}
                        onChange={(e) => updateDraftField(field.key, e.target.value)}
                        placeholder={field.placeholder}
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600"
                      />
                    ) : (
                      <input
                        id={`field-${field.key}`}
                        type="text"
                        value={value}
                        onChange={(e) => updateDraftField(field.key, e.target.value)}
                        placeholder={field.placeholder}
                        className={`w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-600/20 focus:border-emerald-600 ${
                          field.mono ? 'font-mono text-xs' : ''
                        }`}
                      />
                    )}

                    {field.hint && <p className="mt-1 text-xs text-slate-500">{field.hint}</p>}
                  </div>
                );
              })}
            </div>

            <div className="px-5 py-4 border-t border-slate-200 bg-slate-50/50 rounded-b-xl flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <p className="text-xs text-slate-500">
                {isDirty ? (
                  <span className="font-semibold text-amber-700">
                    Tienes cambios sin guardar en este borrador.
                  </span>
                ) : (
                  'Los campos "uno por línea" se guardan como lista en PostgreSQL.'
                )}
              </p>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                {saving ? 'Guardando...' : 'Guardar cambios'}
              </button>
            </div>
          </form>
        )}

        {productSubTab === 'precios' && !isCreatingNew && selectedId && (
          <div
            className="p-5 space-y-6"
            onFocusCapture={() => setIsFocusedInForm(true)}
            onBlurCapture={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsFocusedInForm(false);
              }
            }}
          >
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Precios por país (product_prices) · {draft.name || 'Producto'}
              </h2>
              <p className="text-xs text-slate-500 mt-1">
                Registra aquí el texto exacto que muestra Hotmart en el checkout de cada país. La IA citará <span className="font-mono text-slate-700">display_text</span> tal cual sin convertir ni redondear; para otros países usará el precio en dólares de la ficha.
              </p>
            </div>

            {stalePricesCount > 0 && (
              <div className="p-3.5 rounded-xl border border-amber-300 bg-amber-50 flex items-start gap-2.5 text-xs text-amber-950">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">
                    {stalePricesCount === 1
                      ? '1 precio lleva más de 30 días sin verificarse'
                      : `${stalePricesCount} precios llevan más de 30 días sin verificarse`}
                  </p>
                  <p className="text-amber-800 mt-0.5">
                    Abre tu enlace de pago simulando cada país para comprobar que el monto no haya cambiado por tipo de cambio o impuestos, y pulsa &quot;Verificar hoy&quot;.
                  </p>
                </div>
              </div>
            )}

            {priceFeedback && (
              <div
                className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
                  priceFeedback.type === 'ok'
                    ? 'bg-emerald-50/60 border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {priceFeedback.type === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                )}
                <span>{priceFeedback.text}</span>
              </div>
            )}

            <form
              onSubmit={handleSavePrice}
              className="p-4 rounded-xl border border-slate-200 bg-slate-50/60 space-y-4"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-800">
                  {editingPriceId
                    ? `Editando precio (${priceCountryName || priceCountryCode})`
                    : 'Agregar o actualizar precio por país'}
                </span>
                {editingPriceId && (
                  <button
                    type="button"
                    onClick={resetPriceForm}
                    className="text-xs text-slate-600 hover:text-slate-900 underline"
                  >
                    Cancelar edición
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <div>
                  <label
                    htmlFor="price-country-preset"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Seleccionar país rápido
                  </label>
                  <select
                    id="price-country-preset"
                    value={priceCountryChoice}
                    onChange={(e) => handleCountryPresetChange(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white text-slate-900"
                  >
                    {COUNTRY_CATALOG.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.name} ({c.code} · {c.defaultCurrency})
                      </option>
                    ))}
                    <option value="__OTHER__">Otro país (ingresar manual)</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="price-country-code"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Código país (<span className="font-mono">country_code</span>)
                  </label>
                  <input
                    id="price-country-code"
                    type="text"
                    value={priceCountryCode}
                    onChange={(e) => setPriceCountryCode(e.target.value.toUpperCase())}
                    placeholder="Ej. MX, CO, PE, ES"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white text-slate-900"
                  />
                </div>

                <div>
                  <label
                    htmlFor="price-country-name"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Nombre del país (<span className="font-mono">country_name</span>)
                  </label>
                  <input
                    id="price-country-name"
                    type="text"
                    value={priceCountryName}
                    onChange={(e) => setPriceCountryName(e.target.value)}
                    placeholder="Ej. México"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white text-slate-900"
                  />
                </div>

                <div>
                  <label
                    htmlFor="price-currency"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Moneda (<span className="font-mono">currency</span>)
                  </label>
                  <input
                    id="price-currency"
                    type="text"
                    value={priceCurrency}
                    onChange={(e) => setPriceCurrency(e.target.value.toUpperCase())}
                    placeholder="Ej. MXN, COP, PEN, EUR"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white text-slate-900"
                  />
                </div>

                <div>
                  <label
                    htmlFor="price-amount"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Monto numérico (<span className="font-mono">amount</span>)
                  </label>
                  <input
                    id="price-amount"
                    type="text"
                    value={priceAmountText}
                    onChange={(e) => setPriceAmountText(e.target.value)}
                    placeholder="Ej. 590 o 120000"
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white text-slate-900"
                  />
                </div>

                <div>
                  <label
                    htmlFor="price-verified-at"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Fecha verificación (<span className="font-mono">verified_at</span>)
                  </label>
                  <input
                    id="price-verified-at"
                    type="date"
                    value={priceVerifiedDate}
                    onChange={(e) => setPriceVerifiedDate(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono border border-slate-200 rounded-lg bg-white text-slate-900"
                  />
                </div>

                <div className="sm:col-span-2 lg:col-span-3">
                  <label
                    htmlFor="price-display-text"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Texto mostrado exacto en el checkout (<span className="font-mono">display_text</span>)
                  </label>
                  <input
                    id="price-display-text"
                    type="text"
                    value={priceDisplayText}
                    onChange={(e) => setPriceDisplayText(e.target.value)}
                    placeholder="Ej. $590  ·  $120.000  ·  S/ 149  ·  39 €"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white text-slate-900"
                  />
                  {priceDisplayText.trim() && (
                    <p className="mt-1.5 text-xs text-slate-600">
                      Vista previa para la IA:{' '}
                      <span className="font-medium text-slate-900">
                        {priceDisplayText.trim()}
                        {isAmbiguousCurrencySymbol(priceDisplayText.trim())
                          ? ` ${getCurrencyWords(priceCurrency, priceCountryCode)}`
                          : ''}
                      </span>{' '}
                      (se aclarará que es el precio que verá al abrir el enlace de inscripción).
                    </p>
                  )}
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={savingPrice}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  {savingPrice
                    ? 'Guardando...'
                    : editingPriceId
                      ? 'Actualizar precio'
                      : 'Guardar precio'}
                </button>
              </div>
            </form>

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Precios registrados ({selectedProductPrices.length})
              </h3>

              {selectedProductPrices.length === 0 ? (
                <div className="p-6 rounded-xl border border-dashed border-slate-200 text-center text-xs text-slate-500">
                  Aún no hay precios por país para este producto. Mientras tanto la IA citará el precio en dólares de la ficha.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {selectedProductPrices.map((item) => {
                    const verStatus = getPriceVerificationStatus(item.verifiedAt, 30);
                    const busy = busyPriceId === item.id;
                    const verifiedLabel = item.verifiedAt
                      ? new Date(item.verifiedAt).toLocaleDateString('es-PE', {
                          day: '2-digit',
                          month: 'short',
                          year: 'numeric',
                        })
                      : 'Sin fecha';

                    return (
                      <div
                        key={item.id}
                        className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
                          verStatus.isStale
                            ? 'bg-amber-50/50 border-amber-300'
                            : 'bg-white border-slate-200'
                        }`}
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-slate-900">
                              {item.countryName}
                            </span>
                            <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-700">
                              {item.countryCode} · {item.currency}
                            </span>
                            <span className="text-sm font-bold text-emerald-800">
                              {item.displayText}
                            </span>
                            {item.amount !== null && (
                              <span className="text-xs font-mono text-slate-500 tabular-nums">
                                (amount: {item.amount})
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="text-slate-500">
                              Verificado: {verifiedLabel}
                            </span>
                            {verStatus.isStale ? (
                              <span className="inline-flex items-center gap-1 font-semibold text-amber-800">
                                <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                                {verStatus.daysSince !== null
                                  ? `${verStatus.daysSince} días sin verificar (> 30 días)`
                                  : 'Sin fecha de verificación'}
                              </span>
                            ) : (
                              <span className="text-emerald-700 font-medium">
                                {verStatus.daysSince === 0
                                  ? 'Verificado hoy'
                                  : `Al día (${verStatus.daysSince} días)`}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleVerifyPriceToday(item)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs border border-emerald-200 bg-emerald-50 text-emerald-800 rounded-md hover:bg-emerald-100 disabled:opacity-50"
                          >
                            <Check className="w-3 h-3" />
                            Verificar hoy
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleEditPrice(item)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs border border-slate-200 text-slate-700 rounded-md hover:bg-slate-50 disabled:opacity-50"
                          >
                            <Pencil className="w-3 h-3" />
                            Editar
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDeletePrice(item)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs border border-rose-200 text-rose-700 rounded-md hover:bg-rose-50 disabled:opacity-50"
                          >
                            <Trash2 className="w-3 h-3" />
                            Eliminar
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {productSubTab === 'imagenes' && !isCreatingNew && selectedId && (
          <div className="p-5 space-y-6">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Imágenes para WhatsApp · {draft.name || 'Producto'}
              </h2>
              <p className="text-xs text-slate-500 mt-1">
                Sube imágenes JPG o PNG (máximo 5 MB) al bucket público{' '}
                <span className="font-mono text-slate-700">product-media</span>. La IA solo puede enviar imágenes activas de esta lista (máximo 2 por turno y 3 por conversación, sin repetir la misma imagen al cliente).
              </p>
            </div>

            {mediaFeedback && (
              <div
                className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
                  mediaFeedback.type === 'ok'
                    ? 'bg-emerald-50/60 border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {mediaFeedback.type === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0" />
                )}
                <span>{mediaFeedback.text}</span>
              </div>
            )}

            <form
              onSubmit={handleUploadMedia}
              className="p-4 rounded-xl border border-slate-200 bg-slate-50/60 space-y-4"
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
                <Upload className="w-4 h-4 text-emerald-700" />
                <span>Subir nueva imagen</span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label
                    htmlFor="media-file-input"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Archivo (JPG o PNG, máx. 5 MB)
                  </label>
                  <input
                    ref={fileInputRef}
                    id="media-file-input"
                    type="file"
                    accept="image/jpeg,image/png"
                    onChange={handleFilePicked}
                    className="block w-full text-xs text-slate-600 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border file:border-slate-300 file:text-xs file:font-medium file:bg-white file:text-slate-700 hover:file:bg-slate-50"
                  />
                  {uploadPreviewUrl && (
                    <img
                      src={uploadPreviewUrl}
                      alt="Vista previa"
                      className="mt-2.5 h-24 w-auto rounded-lg border border-slate-200 object-cover"
                    />
                  )}
                </div>

                <div className="space-y-3">
                  <div>
                    <label
                      htmlFor="media-purpose"
                      className="text-xs font-semibold text-slate-800 block mb-1.5"
                    >
                      Propósito (<span className="font-mono">purpose</span>)
                    </label>
                    <select
                      id="media-purpose"
                      value={uploadPurpose}
                      onChange={(e) => {
                        const nextPurpose = e.target.value as MediaPurpose;
                        setUploadPurpose(nextPurpose);
                        setUploadWhenToSend(DEFAULT_WHEN_TO_SEND[nextPurpose]);
                      }}
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg bg-white text-slate-900"
                    >
                      {MEDIA_PURPOSE_LIST.map((p) => (
                        <option key={p} value={p}>
                          {MEDIA_PURPOSE_LABELS[p]} ({p})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="media-title"
                      className="text-xs font-semibold text-slate-800 block mb-1.5"
                    >
                      Título (<span className="font-mono">title</span>)
                    </label>
                    <input
                      id="media-title"
                      type="text"
                      value={uploadTitle}
                      onChange={(e) => setUploadTitle(e.target.value)}
                      placeholder="Ej. Portada oficial del curso"
                      className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                    />
                  </div>
                </div>

                <div className="md:col-span-2">
                  <label
                    htmlFor="media-caption"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Texto de referencia que acompaña la imagen (<span className="font-mono">caption</span>)
                  </label>
                  <textarea
                    id="media-caption"
                    rows={2}
                    value={uploadCaption}
                    onChange={(e) => setUploadCaption(e.target.value)}
                    placeholder="Ej. Te comparto esta imagen referencial de los postres que aprenderás a preparar 🍰"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  />
                  <p className="mt-1 text-xs text-slate-500">
                    Para certificados o fotos de postres, recuerda que es un ejemplo / imagen referencial, sin repetir promociones, cupos, USD ni &quot;hoy gratis&quot;.
                  </p>
                </div>

                <div className="md:col-span-2">
                  <label
                    htmlFor="media-when"
                    className="text-xs font-semibold text-slate-800 block mb-1.5"
                  >
                    Cuándo enviarla (<span className="font-mono">when_to_send</span>)
                  </label>
                  <input
                    id="media-when"
                    type="text"
                    value={uploadWhenToSend}
                    onChange={(e) => setUploadWhenToSend(e.target.value)}
                    placeholder="Ej. Al presentar el curso o cuando pregunten qué incluye"
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-white"
                  />
                </div>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
                <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={uploadIsActive}
                    onChange={(e) => setUploadIsActive(e.target.checked)}
                    className="rounded border-slate-300 text-emerald-700"
                  />
                  Imagen activa (habilitada para que la IA pueda enviarla)
                </label>
                <button
                  type="submit"
                  disabled={uploadingMedia || !uploadFile}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 transition-colors disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {uploadingMedia ? 'Subiendo...' : 'Subir imagen'}
                </button>
              </div>
            </form>

            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-slate-900">
                  Imágenes cargadas ({selectedProductMedia.length})
                </h3>
                <span className="text-xs text-slate-500">
                  Activas: {selectedProductMedia.filter((m) => m.isActive).length}
                </span>
              </div>

              {selectedProductMedia.length === 0 ? (
                <div className="p-6 rounded-xl border border-dashed border-slate-200 text-center text-xs text-slate-500">
                  Todavía no hay imágenes cargadas para este producto.
                </div>
              ) : (
                <div className="space-y-3">
                  {selectedProductMedia.map((item, idx) => {
                    const isEditingItem = editingMediaId === item.id && editMediaDraft;
                    const busy = busyMediaId === item.id;

                    return (
                      <div
                        key={item.id}
                        className={`p-4 rounded-xl border transition-colors ${
                          item.isActive
                            ? 'bg-white border-slate-200'
                            : 'bg-slate-50/70 border-slate-200 opacity-80'
                        }`}
                      >
                        <div className="flex flex-col sm:flex-row gap-4">
                          <img
                            src={item.imageUrl}
                            alt={item.title}
                            className="w-24 h-24 rounded-lg border border-slate-200 object-cover shrink-0 bg-slate-100"
                          />

                          <div className="flex-1 min-w-0 space-y-2">
                            {isEditingItem && editMediaDraft ? (
                              <div className="space-y-2.5">
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                  <select
                                    value={editMediaDraft.purpose}
                                    onChange={(e) =>
                                      setEditMediaDraft({
                                        ...editMediaDraft,
                                        purpose: e.target.value as MediaPurpose,
                                      })
                                    }
                                    className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                                  >
                                    {MEDIA_PURPOSE_LIST.map((p) => (
                                      <option key={p} value={p}>
                                        {MEDIA_PURPOSE_LABELS[p]} ({p})
                                      </option>
                                    ))}
                                  </select>
                                  <input
                                    type="text"
                                    value={editMediaDraft.title}
                                    onChange={(e) =>
                                      setEditMediaDraft({
                                        ...editMediaDraft,
                                        title: e.target.value,
                                      })
                                    }
                                    placeholder="Título"
                                    className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                                  />
                                </div>
                                <textarea
                                  rows={2}
                                  value={editMediaDraft.caption}
                                  onChange={(e) =>
                                    setEditMediaDraft({
                                      ...editMediaDraft,
                                      caption: e.target.value,
                                    })
                                  }
                                  placeholder="Caption"
                                  className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                                />
                                <input
                                  type="text"
                                  value={editMediaDraft.whenToSend}
                                  onChange={(e) =>
                                    setEditMediaDraft({
                                      ...editMediaDraft,
                                      whenToSend: e.target.value,
                                    })
                                  }
                                  placeholder="Cuándo enviarla"
                                  className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg"
                                />
                                <div className="flex items-center justify-end gap-2">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingMediaId(null);
                                      setEditMediaDraft(null);
                                    }}
                                    className="px-3 py-1.5 text-xs border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50"
                                  >
                                    Cancelar
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleSaveMediaEdit(item.id)}
                                    className="px-3 py-1.5 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 disabled:opacity-50"
                                  >
                                    Guardar
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                                    <span className="text-xs font-mono text-slate-400 tabular-nums">
                                      #{idx + 1}
                                    </span>
                                    <h4 className="text-sm font-semibold text-slate-900 truncate">
                                      {item.title}
                                    </h4>
                                    <span className="text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded px-2 py-0.5">
                                      {MEDIA_PURPOSE_LABELS[item.purpose]}
                                    </span>
                                    {!item.isActive && (
                                      <span className="text-xs text-amber-700 font-medium">
                                        Desactivada
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {item.caption && (
                                  <p className="text-xs text-slate-700 whitespace-pre-wrap">
                                    <span className="font-semibold text-slate-500">Caption: </span>
                                    {item.caption}
                                  </p>
                                )}
                                {item.whenToSend && (
                                  <p className="text-xs text-slate-500">
                                    <span className="font-semibold">Cuándo enviarla: </span>
                                    {item.whenToSend}
                                  </p>
                                )}

                                <div className="flex flex-wrap items-center gap-2 pt-1">
                                  <button
                                    type="button"
                                    disabled={busy || idx === 0}
                                    onClick={() => void handleMoveMedia(idx, -1)}
                                    title="Subir orden"
                                    className="inline-flex items-center gap-1 px-2 py-1 text-xs border border-slate-200 rounded-md text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                                  >
                                    <ArrowUp className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy || idx === selectedProductMedia.length - 1}
                                    onClick={() => void handleMoveMedia(idx, 1)}
                                    title="Bajar orden"
                                    className="inline-flex items-center gap-1 px-2 py-1 text-xs border border-slate-200 rounded-md text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                                  >
                                    <ArrowDown className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleToggleMediaActive(item)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-slate-200 rounded-md text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                                  >
                                    {item.isActive ? (
                                      <>
                                        <EyeOff className="w-3 h-3" />
                                        Desactivar
                                      </>
                                    ) : (
                                      <>
                                        <Eye className="w-3 h-3" />
                                        Activar
                                      </>
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                      setEditingMediaId(item.id);
                                      setEditMediaDraft({
                                        purpose: item.purpose,
                                        title: item.title,
                                        caption: item.caption,
                                        whenToSend: item.whenToSend,
                                        isActive: item.isActive,
                                      });
                                    }}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-slate-200 rounded-md text-slate-700 hover:bg-slate-50"
                                  >
                                    <Pencil className="w-3 h-3" />
                                    Editar
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleDeleteMedia(item.id)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs border border-rose-200 text-rose-700 rounded-md hover:bg-rose-50 disabled:opacity-50"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                    Eliminar
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};
