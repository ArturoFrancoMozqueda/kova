import {
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import {
  CATALOG_CREATE_PERMISSION,
  CATALOG_DELETE_PERMISSION,
  CATALOG_UPDATE_PERMISSION,
  usePermission,
} from "../auth/permissions";
import { copy } from "../i18n/messages";
import { formatMoney, formatMoneyDelta } from "../orders/format";
import { applyPreset } from "../onboarding/api";
import type { PresetName } from "../onboarding/api";
import { PresetPicker } from "./PresetPicker";
import {
  createCategory,
  createModifierGroup,
  createModifierOption,
  createProduct,
  deactivateCategory,
  deactivateModifierGroup,
  deactivateModifierOption,
  deactivateProduct,
  deleteProductImage,
  listCategories,
  listModifierGroups,
  listProducts,
  setProductModifierGroups,
  updateCategory,
  updateProduct,
  uploadProductImage,
  ApiError,
} from "./api";
import type { Category, ModifierGroup, Product } from "./types";
import { STOCK_UNITS, formatStockQuantity, isSellable, stockUnitLabels, stockUnitOf, type StockUnit } from "./units";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ProductStoryCard } from "./ProductStoryCard";
import { IngredientLinesDialog } from "@/recipes/IngredientLinesDialog";
import { RecipeCostReview } from "@/recipes/RecipeCostReview";
import { getBatchRecipe, getOptionConsumption, getRecipe, saveBatchRecipe, saveOptionConsumption, saveRecipe } from "@/recipes/api";
import { compressImage } from "@/lib/compressImage";
import { resolveApiErrorMessage } from "@/lib/apiError";
import { ProductThumbnail } from "./ProductThumbnail";
import { ImagePositionEditor } from "./ImagePositionEditor";
import { ProductPreview } from "./ProductPreview";
import { CatalogImportDialog } from "./CatalogImportDialog";

import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { ViewHeader } from "@/components/ui/view-header";
import { ViewLayout } from "@/components/ui/view-layout";
import { ViewError } from "@/components/ui/view-states";
import { listPrepStations, type PrepStation } from "@/prep/api";
import { useToast } from "@/components/ui/toast";
import {
  Plus,
  Pencil,
  Trash2,
  Package,
  FolderOpen,
  Layers,
  ChevronDown,
  ChevronUp,
  Tag,
  Sparkles,
  Loader2,
  BarChart2,
  Search,
  ImagePlus,
  X as XIcon,
  CircleDollarSign,
  Save,
  Upload,
  Image as ImageIcon,
  ScanBarcode,
  type LucideIcon,
  Scale,
  ChefHat,
  CookingPot,
  LayoutGrid,
  List as ListIcon,
} from "lucide-react";
import { SectionHeadingIcon } from "@/components/ui/section-heading-icon";
import { ActionDisclosure } from "@/components/ui/action-disclosure";
import { trackFunnelEventOnce } from "@/telemetry/funnel";
import { cn } from "@/lib/utils";

type LoadState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; categories: Category[]; products: Product[]; modifierGroups: ModifierGroup[] };

type Modal =
  | null
  | { type: "category-create" }
  | { type: "category-edit"; category: Category }
  | { type: "product-create"; defaultTrackInventory?: boolean }
  | { type: "product-edit"; product: Product };

type ProductSort = "name_asc" | "price_desc" | "price_asc" | "stock_first";

type ProductViewMode = "list" | "gallery";
// A display preference only (no business or session data), kept per device.
const PRODUCT_VIEW_KEY = "kova-catalog-product-view";

function readProductView(): ProductViewMode {
  try {
    return window.localStorage.getItem(PRODUCT_VIEW_KEY) === "gallery" ? "gallery" : "list";
  } catch {
    return "list";
  }
}

function saveProductView(value: ProductViewMode) {
  try {
    window.localStorage.setItem(PRODUCT_VIEW_KEY, value);
  } catch {
    // Private mode or full storage: the choice lasts for this visit only.
  }
}

/** Photos feed Caja, the online menu and orders; ingredients appear in none. */
function needsPhoto(product: Product): boolean {
  return product.is_active && isSellable(product);
}

/** Clicks on a row/card open the editor unless they hit one of its controls. */
function fromControl(event: { target: EventTarget }): boolean {
  return event.target instanceof Element && event.target.closest("button, a, input, select, textarea, [role=group]") !== null;
}

// Describes a pending destructive action awaiting confirmation, shared by the
// catalog view and the modifier panel.
type ConfirmRequest = {
  title: string;
  body: string;
  confirmLabel: string;
  run: () => Promise<void>;
};

export default function CatalogView() {
  useDocumentTitle(copy.documentTitles.catalog);
  const canCreate = usePermission(CATALOG_CREATE_PERMISSION);
  const canUpdate = usePermission(CATALOG_UPDATE_PERMISSION);
  const canDelete = usePermission(CATALOG_DELETE_PERMISSION);

  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const [modal, setModal] = useState<Modal>(null);
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const [pending, setPending] = useState(false);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const { toast } = useToast();

  const runConfirmRequest = useCallback(async () => {
    if (!confirmRequest) return;
    try {
      await confirmRequest.run();
    } finally {
      setConfirmRequest(null);
    }
  }, [confirmRequest]);
  const navigate = useNavigate();

  const [showModifiers, setShowModifiers] = useState(false);
  const [presetApplying, setPresetApplying] = useState(false);
  const [storyProduct, setStoryProduct] = useState<Product | null>(null);
  const [recipeProduct, setRecipeProduct] = useState<Product | null>(null);
  const [batchRecipeProduct, setBatchRecipeProduct] = useState<Product | null>(null);
  const [consumptionOption, setConsumptionOption] = useState<{ id: string; name: string } | null>(null);
  const [productSearch, setProductSearch] = useState(() => searchParams.get("search") ?? "");
  const [productSort, setProductSort] = useState<ProductSort>("name_asc");
  const [productView, setProductViewState] = useState<ProductViewMode>(readProductView);
  const setProductView = (value: ProductViewMode) => {
    setProductViewState(value);
    saveProductView(value);
  };
  const [onlyWithoutPhoto, setOnlyWithoutPhoto] = useState(false);
  const [showCostEditor, setShowCostEditor] = useState(false);
  const [showImport, setShowImport] = useState(false);

  useEffect(() => {
    const incomingSearch = searchParams.get("search");
    if (incomingSearch !== null) setProductSearch(incomingSearch);
  }, [searchParams]);

  const load = useCallback(async () => {
    setLoadState({ status: "loading" });
    try {
      const [categories, products, modifierGroups] = await Promise.all([
        listCategories(), listProducts(), listModifierGroups(),
      ]);
      setLoadState({ status: "ready", categories, products, modifierGroups });
    } catch {
      setLoadState({ status: "error" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!canCreate || loadState.status !== "ready" || modal || searchParams.has("edit")) return;
    const setupParam = searchParams.get("new") === "product"
      ? "new=product"
      : searchParams.get("inventory") === "activate"
        ? "inventory=activate"
        : null;
    if (!setupParam) return;
    // Creation links are one-shot intents. Consume only recognized commands,
    // preserving filters so cancelling and selecting the task again works.
    const remaining = new URLSearchParams(searchParams);
    if (remaining.get("new") === "product") remaining.delete("new");
    if (remaining.get("inventory") === "activate") remaining.delete("inventory");
    navigate({ pathname: location.pathname,
      search: remaining.size ? `?${remaining.toString()}` : "", hash: location.hash,
    }, { replace: true, state: location.state });
    setModal({
      type: "product-create",
      defaultTrackInventory: setupParam === "inventory=activate",
    });
  }, [canCreate, loadState.status, modal, searchParams, navigate, location.pathname, location.hash, location.state]);

  useEffect(() => {
    const requestedId = searchParams.get("edit");
    if (!requestedId || !canUpdate || loadState.status !== "ready" || modal) return;
    const product = loadState.products.find(row => row.id === requestedId);
    const remaining = new URLSearchParams(searchParams);
    remaining.delete("edit"); remaining.delete("new"); remaining.delete("inventory");
    navigate({ pathname: location.pathname, search: remaining.size ? `?${remaining}` : "", hash: location.hash }, { replace: true, state: location.state });
    if (product) setModal({ type: "product-edit", product });
    else toast("Este producto ya no está disponible en el catálogo de este negocio.", "error");
  }, [canUpdate, loadState, modal, searchParams, navigate, location.pathname, location.hash, location.state, toast]);

  const showNotice = (msg: string, variant: "success" | "error" = "success") => {
    toast(msg, variant);
  };

  const showCatalogError = (error: unknown) => {
    if (error instanceof ApiError && error.status === 402) {
      toast(copy.catalog.billingRequired, {
        variant: "error",
        durationMs: 8000,
        action: {
          label: copy.catalog.billingRequiredCta,
          onAction: () => navigate("/settings/billing"),
        },
      });
      return;
    }
    showNotice(resolveApiErrorMessage(error, copy.catalog.operationError), "error");
  };

  const handleApplyPreset = async (preset: PresetName) => {
    setPresetApplying(true);
    try {
      const result = await applyPreset(preset);
      if (result.skipped) {
        showNotice(copy.onboarding.presetSkipped);
      } else {
        showNotice(copy.onboarding.presetApplied(result.products_created));
        await load();
      }
    } catch (error) {
      showCatalogError(error);
    } finally {
      setPresetApplying(false);
    }
  };

  const visibleProducts = useMemo(() => {
    if (loadState.status !== "ready") return [];
    const query = productSearch.trim().toLowerCase();
    const filtered = loadState.products.filter((product) => {
      const matchesCategory = selectedCategoryId ? product.category_id === selectedCategoryId : true;
      const matchesSearch = query
        ? [product.name, product.sku ?? "", product.barcode ?? "", product.description ?? ""]
            .some((value) => value.toLowerCase().includes(query))
        : true;
      const matchesPhoto = onlyWithoutPhoto ? needsPhoto(product) && !product.image_url : true;
      return matchesCategory && matchesSearch && matchesPhoto;
    });

    return [...filtered].sort((a, b) => {
      if (productSort === "price_desc") return Number(b.price_amount) - Number(a.price_amount);
      if (productSort === "price_asc") return Number(a.price_amount) - Number(b.price_amount);
      if (productSort === "stock_first") {
        if (a.track_inventory !== b.track_inventory) return a.track_inventory ? -1 : 1;
      }
      return a.name.localeCompare(b.name, "es-MX");
    });
  }, [loadState, onlyWithoutPhoto, productSearch, productSort, selectedCategoryId]);

  /* ---- Loading state ---- */
  if (loadState.status === "loading") {
    return (
      <ViewLayout width="wide" className="space-y-6" aria-busy="true">
        <div className="flex items-center justify-between">
          <ViewHeader title={copy.catalog.title} meta={copy.catalog.loading} />
          <Skeleton className="h-9 w-32" />
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-[280px_1fr] gap-6">
          <Card>
            <CardContent className="p-5 space-y-3">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-5">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {Array.from({ length: 6 }).map((_, i) => (
                  <Skeleton key={i} className="h-32 w-full rounded-lg" />
                ))}
              </div>
            </CardContent>
          </Card>
        </div>
      </ViewLayout>
    );
  }

  /* ---- Error state ---- */
  if (loadState.status === "error") {
    return (
      <ViewLayout width="wide">
        <ViewError
          message={copy.catalog.loadError}
          onRetry={() => void load()}
          retryLabel={copy.catalog.retry}
        />
      </ViewLayout>
    );
  }

  const { categories } = loadState;
  const activeProducts = loadState.products.filter((product) => product.is_active);
  const trackedProducts = activeProducts.filter((product) => product.track_inventory);
  const photoBase = loadState.products.filter(needsPhoto);
  const withPhotoCount = photoBase.filter((product) => product.image_url).length;
  const withoutPhotoCount = photoBase.length - withPhotoCount;
  const categoryName = (product: Product) =>
    categories.find((category) => category.id === product.category_id)?.name ?? null;
  const openEditor = (product: Product) => setModal({ type: "product-edit", product });
  const productActions = (product: Product) => (
    <div className="flex shrink-0 items-center justify-end gap-1">
      {canUpdate && (
        <Button
          variant="outline"
          size="sm"
          className="min-h-11 lg:min-h-8"
          aria-label={`Editar ${product.name}`}
          onClick={() => openEditor(product)}
        >
          <Pencil className="h-4 w-4" aria-hidden="true" />
          {copy.catalog.editAction}
        </Button>
      )}
      <ActionDisclosure
        label={copy.catalog.moreActions(product.name)}
        actions={[
          { label: copy.catalog.actionStory, icon: <BarChart2 className="h-4 w-4" aria-hidden="true" />, onSelect: () => setStoryProduct(product) },
          ...(canUpdate && isSellable(product) && !product.track_inventory
            ? [{ label: copy.catalog.actionRecipe, icon: <ChefHat className="h-4 w-4" aria-hidden="true" />, onSelect: () => setRecipeProduct(product) }]
            : []),
          ...(canUpdate && product.track_inventory && !product.track_lots
            ? [{ label: copy.catalog.actionBatchRecipe, icon: <CookingPot className="h-4 w-4" aria-hidden="true" />, onSelect: () => setBatchRecipeProduct(product) }]
            : []),
        ]}
      />
    </div>
  );
  const catalogReady = activeProducts.length > 0;
  const setupNext = activeProducts.length === 0
    ? copy.catalog.setupNextProducts
    : trackedProducts.length === 0
      ? copy.catalog.setupNextInventory
      : copy.catalog.setupNextDone;
  const statusTitle = activeProducts.length === 0
    ? copy.catalog.statusNeedsProducts
    : trackedProducts.length === 0
      ? copy.catalog.statusReadyNoInventory
      : copy.catalog.statusReady;
  const statusBody = activeProducts.length === 0
    ? copy.catalog.statusNeedsProductsBody
    : trackedProducts.length === 0
      ? copy.catalog.statusReadyNoInventoryBody
      : copy.catalog.statusReadyBody;

  return (
    <ViewLayout width="wide" className="space-y-6">
      {/* Page header */}
      <ViewHeader
        title={copy.catalog.title}
        meta={copy.catalog.activeProducts(activeProducts.length)}
        actions={canCreate || canUpdate ? (
          <div className="flex flex-wrap items-center gap-2">
            {canUpdate && (
              <Link to="/settings/public-catalog" className={buttonVariants({ variant: "outline", size: "sm" })}>
                Compartir catálogo
              </Link>
            )}
            {canCreate && (
              <Button size="sm" onClick={() => setModal({ type: "product-create" })}>
                <Plus className="h-4 w-4" />
                {copy.catalog.newProduct}
              </Button>
            )}
          </div>
        ) : undefined}
      />

      {canUpdate && searchParams.get("review") === "recipe-costs" && (
        // Re-read when any catalog cost changes, so a completed cost leaves the list.
        <RecipeCostReview key={activeProducts.map((product) => `${product.id}:${product.cost_price ?? ""}`).join("|")} />
      )}

      {/* Preset banner — shown only when catalog is empty and user can create */}
      {activeProducts.length === 0 && canCreate && (
        <div className="rounded-kova-lg border border-kova-blue/20 bg-kova-blue/[0.03] p-5">
          <div className="flex items-start gap-3 mb-4">
            <div className="flex h-9 w-9 items-center justify-center rounded-kova-md bg-kova-blue/10 shrink-0">
              <Sparkles className="h-5 w-5 text-kova-blue" />
            </div>
            <div>
              <p className="font-semibold text-sm">{copy.onboarding.presetTitle}</p>
              <p className="text-sm text-muted-foreground mt-0.5">{copy.onboarding.presetSubtitle}</p>
            </div>
          </div>
          <PresetPicker disabled={presetApplying} onApply={preset => void handleApplyPreset(preset)} />
          {presetApplying && (
            <div className="flex items-center gap-2 mt-3 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {copy.onboarding.presetApplying}
            </div>
          )}
        </div>
      )}

      {!catalogReady && <div className={cn(
        "rounded-kova-lg border border-kova-border bg-white shadow-kova-card",
        catalogReady && trackedProducts.length > 0 ? "px-4 py-3" : "p-5",
      )}>
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0">
            <div className={cn("flex items-center gap-2", !(catalogReady && trackedProducts.length > 0) && "mb-2")}>
              <Badge variant={catalogReady ? "success" : "warning"}>
                {catalogReady ? copy.catalog.statusBadgeReady : copy.catalog.statusBadgeSetup}
              </Badge>
              {catalogReady && trackedProducts.length > 0 ? (
                <p className="truncate text-sm font-medium text-muted-foreground">{statusTitle}</p>
              ) : (
                <p className="text-xs font-semibold uppercase tracking-[0.1em] text-muted-foreground">
                  {copy.catalog.setupNext}
                </p>
              )}
            </div>
            {!(catalogReady && trackedProducts.length > 0) && (
              <>
                <p className="text-lg font-semibold tracking-tight">{statusTitle}</p>
                <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">{statusBody}</p>
              </>
            )}
          </div>
          <div className={cn(
            "grid sm:grid-cols-3",
            catalogReady && trackedProducts.length > 0 ? "gap-4 text-right" : "gap-3 lg:min-w-[420px]",
          )}>
            <div className={cn(!(catalogReady && trackedProducts.length > 0) && "rounded-kova-md border border-kova-border bg-kova-mist p-3")}>
              <p className="text-xs text-muted-foreground">{copy.catalog.products}</p>
              <p className="mt-1 text-sm font-semibold">{copy.catalog.activeProducts(activeProducts.length)}</p>
            </div>
            <div className={cn(!(catalogReady && trackedProducts.length > 0) && "rounded-kova-md border border-kova-border bg-kova-mist p-3")}>
              <p className="text-xs text-muted-foreground">{copy.catalog.categories}</p>
              <p className="mt-1 text-sm font-semibold">{copy.catalog.activeCategories(categories.length)}</p>
            </div>
            <div className={cn(!(catalogReady && trackedProducts.length > 0) && "rounded-kova-md border border-kova-border bg-kova-mist p-3")}>
              <p className="text-xs text-muted-foreground">{copy.catalog.inventory}</p>
              <p className="mt-1 text-sm font-semibold">{copy.catalog.inventoryTracked(trackedProducts.length)}</p>
            </div>
          </div>
        </div>
        {!(catalogReady && trackedProducts.length > 0) && (
          <p className="mt-4 rounded-kova-md bg-kova-mist px-3 py-2 text-sm text-muted-foreground">{setupNext}</p>
        )}
      </div>}

      <div className="space-y-4">
        {/* Categories remain directly selectable in a compact, unframed strip. */}
        <section aria-label={copy.catalog.categories} className="border-y border-kova-border py-3 lg:flex lg:items-center lg:gap-4">
          <div className="mb-2 flex shrink-0 items-center justify-between gap-3 lg:mb-0">
            <h2 className="flex items-center gap-2 text-base font-semibold leading-none tracking-tight">
              <FolderOpen className="h-4 w-4 text-muted-foreground" />
              {copy.catalog.categories}
            </h2>
            {canCreate && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={copy.catalog.newCategory}
                onClick={() => setModal({ type: "category-create" })}
              >
                <Plus className="h-4 w-4" />
              </Button>
            )}
          </div>
          <div className="flex min-w-0 flex-nowrap items-center gap-2 overflow-x-auto py-1 sm:flex-wrap">
            {/* All products filter */}
            <button
              type="button"
              aria-pressed={selectedCategoryId === null}
              className={cn(
                "flex shrink-0 items-center gap-2 rounded-full border px-3 py-2 text-sm font-medium transition-colors text-left",
                selectedCategoryId === null
                  ? "border-kova-ink bg-kova-ink text-white"
                  : "border-kova-border bg-white text-muted-foreground hover:bg-accent hover:text-accent-foreground",
              )}
              onClick={() => setSelectedCategoryId(null)}
            >
              <Layers className="h-4 w-4" />
              {copy.catalog.allProducts}
            </button>

            {categories.map((cat) => (
              <div
                key={cat.id}
                className={cn(
                  "group flex shrink-0 items-center overflow-hidden rounded-full border transition-colors",
                  selectedCategoryId === cat.id
                    ? "border-kova-ink bg-kova-ink"
                    : "border-kova-border bg-white hover:bg-accent",
                )}
              >
                <button
                  type="button"
                  aria-pressed={selectedCategoryId === cat.id}
                  className={cn(
                    "text-left px-3 py-2 text-sm font-medium transition-colors truncate",
                    selectedCategoryId === cat.id
                      ? "text-white"
                      : "text-muted-foreground hover:text-accent-foreground",
                  )}
                  onClick={() => setSelectedCategoryId(cat.id)}
                >
                  {cat.name}
                </button>
                {/* Edit/deactivate ride on the selected chip only. Shown on every
                    chip they made each one ~3× wider on a phone (two 44px targets
                    per category) and left invisible gaps on desktop. Select a
                    category to manage it. */}
                {selectedCategoryId === cat.id && (canUpdate || canDelete) ? (
                <div className="flex animate-fade-in items-center gap-0.5 pr-1">
                  {canUpdate && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-11 w-11 text-white hover:bg-white/10 hover:text-white lg:h-8 lg:w-8"
                      aria-label={`Editar ${cat.name}`}
                      onClick={() => setModal({ type: "category-edit", category: cat })}
                    >
                      <Pencil className="h-4 w-4" />
                    </Button>
                  )}
                  {canDelete && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-11 w-11 text-white/80 hover:bg-white/10 hover:text-white lg:h-8 lg:w-8"
                      aria-label={`Desactivar ${cat.name}`}
                      onClick={() =>
                        setConfirmRequest({
                          title: copy.catalog.confirmCategoryTitle,
                          body: copy.catalog.confirmCategoryBody(cat.name),
                          confirmLabel: copy.catalog.confirmDeactivateAction,
                          run: async () => {
                            setPending(true);
                            try {
                              await deactivateCategory(cat.id);
                              showNotice(copy.catalog.categoryDeactivated);
                              if (selectedCategoryId === cat.id) setSelectedCategoryId(null);
                              await load();
                            } catch (error) {
                              showCatalogError(error);
                            } finally {
                              setPending(false);
                            }
                          },
                        })
                      }
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
                ) : null}
              </div>
            ))}

            {categories.length === 0 && !modal && (
              <p className="px-2 py-2 text-sm text-muted-foreground">
                {copy.catalog.emptyCategories}
              </p>
            )}
          </div>
        </section>

        {/* ---- Products grid ---- */}
        <Card>
          {/* Wraps as a whole: on a phone the two tools drop under the title as
              one row instead of stacking into a ragged right-aligned column. */}
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-3">
            <h2 className="flex items-center gap-2 text-base font-semibold leading-none tracking-tight">
              <Tag className="h-4 w-4 text-muted-foreground" />
              {copy.catalog.products}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {canUpdate && visibleProducts.length > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setShowCostEditor((value) => !value)}
                  aria-expanded={showCostEditor}
                >
                  <CircleDollarSign className="h-4 w-4" />
                  {copy.catalog.editCosts}
                </Button>
              )}
              {canCreate && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setShowImport(true)}
                >
                  <Upload className="h-4 w-4" />
                  {copy.catalog.importCsv}
                </Button>
              )}
            </div>
          </CardHeader>
          <CardContent>
            {showCostEditor && canUpdate && (
              <ProductCostEditor
                key={visibleProducts
                  .map((product) => `${product.id}:${product.cost_price ?? ""}`)
                  .join("|")}
                products={visibleProducts}
                pending={pending}
                onCancel={() => setShowCostEditor(false)}
                onSave={async (updates) => {
                  setPending(true);
                  try {
                    for (const update of updates) {
                      await updateProduct(update.id, { cost_price: update.cost_price });
                    }
                    showNotice(copy.catalog.costsUpdated(updates.length));
                    setShowCostEditor(false);
                    await load();
                  } catch (error) {
                    showCatalogError(error);
                    await load();
                  } finally {
                    setPending(false);
                  }
                }}
              />
            )}
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              {photoBase.length > 0 ? (
                <div className="flex min-w-0 flex-[1_1_300px] items-center gap-3">
                  <div className="min-w-[120px] max-w-[220px] flex-1">
                    <p className="text-sm font-medium tabular-nums">{copy.catalog.photoMeter(withPhotoCount, photoBase.length)}</p>
                    <div
                      role="meter"
                      aria-label={copy.catalog.photoMeterLabel}
                      aria-valuemin={0}
                      aria-valuemax={photoBase.length}
                      aria-valuenow={withPhotoCount}
                      aria-valuetext={copy.catalog.photoMeter(withPhotoCount, photoBase.length)}
                      title={copy.catalog.photoMeterHint}
                      className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-kova-mist"
                    >
                      <div
                        className={cn("h-full rounded-full", withoutPhotoCount === 0 ? "bg-kova-growth" : "bg-kova-blue")}
                        style={{ width: `${(withPhotoCount / photoBase.length) * 100}%` }}
                      />
                    </div>
                  </div>
                  {(withoutPhotoCount > 0 || onlyWithoutPhoto) && (
                    <button
                      type="button"
                      aria-pressed={onlyWithoutPhoto}
                      onClick={() => setOnlyWithoutPhoto((value) => !value)}
                      className={cn(
                        "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:min-h-9",
                        onlyWithoutPhoto
                          ? "border-kova-ink bg-kova-ink text-white"
                          : "border-kova-border bg-white text-kova-ink hover:bg-kova-mist",
                      )}
                    >
                      <ImageIcon className="h-4 w-4" aria-hidden="true" />
                      {copy.catalog.filterNoPhoto(withoutPhotoCount)}
                      {onlyWithoutPhoto && <XIcon className="h-3.5 w-3.5" aria-hidden="true" />}
                    </button>
                  )}
                </div>
              ) : <span />}
              <SegmentedControl
                ariaLabel={copy.catalog.viewLabel}
                options={[
                  { value: "list", label: <span className="inline-flex items-center gap-1.5"><ListIcon className="h-3.5 w-3.5" aria-hidden="true" />{copy.catalog.viewList}</span> },
                  { value: "gallery", label: <span className="inline-flex items-center gap-1.5"><LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />{copy.catalog.viewGallery}</span> },
                ] as const}
                value={productView}
                onValueChange={setProductView}
              />
            </div>
            <div className="mb-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_220px]">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Label className="sr-only" htmlFor="catalog-product-search">
                  {copy.catalog.searchProducts}
                </Label>
                <Input
                  id="catalog-product-search"
                  value={productSearch}
                  onChange={(event) => setProductSearch(event.target.value)}
                  placeholder={copy.catalog.searchProductsPlaceholder}
                  className="pl-9"
                />
              </div>
              <div>
                <Label className="sr-only" htmlFor="catalog-product-sort">
                  {copy.catalog.sortProducts}
                </Label>
                <Select
                  id="catalog-product-sort"
                  value={productSort}
                  onChange={(event) => setProductSort(event.target.value as ProductSort)}
                  aria-label={copy.catalog.sortProducts}
                >
                  <option value="name_asc">{copy.catalog.sortNameAsc}</option>
                  <option value="price_desc">{copy.catalog.sortPriceDesc}</option>
                  <option value="price_asc">{copy.catalog.sortPriceAsc}</option>
                  <option value="stock_first">{copy.catalog.sortInventoryFirst}</option>
                </Select>
              </div>
            </div>
            {visibleProducts.length === 0 && !modal && onlyWithoutPhoto ? (
              <div className="mx-auto flex max-w-md flex-col items-center justify-center rounded-kova-lg border border-kova-border bg-kova-mist/40 px-6 py-10 text-center">
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white text-kova-growth">
                  <ImageIcon className="h-6 w-6" aria-hidden="true" />
                </div>
                <p className="text-base font-semibold">{withoutPhotoCount === 0 ? copy.catalog.noPhotoEmptyTitle : copy.catalog.products}</p>
                <p className="mt-1 text-sm text-muted-foreground">{copy.catalog.noPhotoEmptyBody}</p>
                <Button size="sm" variant="outline" className="mt-4" onClick={() => setOnlyWithoutPhoto(false)}>
                  {copy.catalog.allProducts}
                </Button>
              </div>
            ) : visibleProducts.length === 0 && !modal ? (
              <div className="mx-auto flex max-w-md flex-col items-center justify-center rounded-kova-lg border border-kova-border bg-kova-mist/40 px-6 py-10 text-center">
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white text-kova-blue">
                  <Package className="h-6 w-6" />
                </div>
                <p className="text-base font-semibold">{copy.catalog.emptyProductsTitle}</p>
                <p className="mt-1 text-sm text-muted-foreground">{copy.catalog.emptyProductsBody}</p>
                {canCreate ? (
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    <Button size="sm" onClick={() => setModal({ type: "product-create" })}>
                      <Plus className="h-4 w-4" />
                      {copy.catalog.newProduct}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : productView === "gallery" ? (
              <ul aria-label={copy.catalog.products} className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
                {visibleProducts.map((product) => (
                  /* Mouse-only convenience target, like the list row: the
                     labelled "Editar" button is the keyboard/SR path. */
                  // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
                  <li
                    key={product.id}
                    className={cn(
                      "flex min-w-0 flex-col rounded-kova-lg border border-kova-border bg-white transition-shadow hover:shadow-kova-card",
                      canUpdate && "cursor-pointer",
                    )}
                    onClick={canUpdate ? (event) => { if (!fromControl(event)) openEditor(product); } : undefined}
                  >
                    <div className="overflow-hidden rounded-t-kova-lg">
                      <ProductThumbnail product={product} variant="tile" placeholder="monogram" />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col gap-1 p-3">
                      <h3 className="line-clamp-2 text-sm font-semibold leading-snug">{product.name}</h3>
                      <p className="truncate text-xs text-muted-foreground">{categoryName(product) ?? product.sku ?? "\u00a0"}</p>
                      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-1">
                        <span className="text-sm font-bold tabular-nums text-kova-ink">
                          {isSellable(product) ? formatMoney(product.price_amount) : <Badge variant="secondary">{copy.catalog.ingredientBadge}</Badge>}
                        </span>
                        {needsPhoto(product) && !product.image_url && (
                          <Badge variant="warning">{copy.catalog.noPhotoBadge}</Badge>
                        )}
                      </div>
                      <div className="mt-2 border-t border-kova-border pt-2">{productActions(product)}</div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="-mx-5 border-t border-kova-border bg-white">
                <div className="hidden grid-cols-[64px_minmax(180px,2fr)_minmax(120px,1fr)_120px_130px_150px] items-center gap-3 border-b border-kova-border bg-kova-mist/60 px-4 py-3 text-xs font-medium text-kova-muted lg:grid">
                  <span aria-hidden="true" />
                  <span>{copy.catalog.products}</span>
                  <span>{copy.catalog.categories}</span>
                  <span className="text-right">Precio</span>
                  <span className="text-right">{copy.catalog.costColumn}</span>
                  <span className="sr-only">Acciones</span>
                </div>
                {visibleProducts.map((product) => (
                  /* Mouse-only convenience target: the card body duplicates the
                     labelled "Editar {product.name}" button inside it, which is
                     the keyboard/SR path to the same action. */
                  // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
                  <div
                    key={product.id}
                    className={cn(
                      "group relative grid grid-cols-[64px_minmax(0,1fr)_auto] items-center gap-3 border-b border-kova-border bg-white p-3 transition-colors last:border-b-0 hover:bg-kova-mist/45 lg:grid-cols-[64px_minmax(180px,2fr)_minmax(120px,1fr)_120px_130px_150px] lg:px-4",
                      canUpdate && "cursor-pointer",
                    )}
                    onClick={canUpdate ? (event) => { if (!fromControl(event)) openEditor(product); } : undefined}
                  >
                    <ProductThumbnail product={product} placeholder="monogram" />
                    <div className="min-w-0">
                      <div className="min-w-0">
                        <h3 className="line-clamp-2 text-sm font-semibold">{product.name}</h3>
                        {product.sku && (
                          <p className="text-xs text-muted-foreground mt-0.5">{product.sku}</p>
                        )}
                      </div>
                    </div>
                    <p className="hidden truncate text-sm text-muted-foreground lg:block">
                      {categoryName(product) ?? "—"}
                    </p>
                    <span className="text-right text-base font-bold text-kova-blue tabular-nums lg:text-sm lg:text-kova-ink">
                      {isSellable(product) ? formatMoney(product.price_amount) : <Badge variant="secondary">{copy.catalog.ingredientBadge}</Badge>}
                    </span>
                    <div className="col-span-2 flex items-center gap-2 pl-[60px] lg:col-span-1 lg:justify-end lg:pl-0">
                      {canUpdate && (
                        <Badge variant={product.cost_price == null ? "warning" : "secondary"}>
                          {product.cost_price == null
                            ? copy.catalog.productCostMissing
                            : copy.catalog.productCostKnown(
                              product.purchase_unit_label
                                ? `${formatMoney(product.cost_price)} / ${product.purchase_unit_label}`
                                : formatMoney(product.cost_price),
                            )}
                        </Badge>
                      )}
                    </div>
                    {productActions(product)}
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* ---- Modifier Groups section ---- */}
      {canCreate && (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
            <h2 className="flex items-center gap-2 text-base font-semibold leading-none tracking-tight">
              <Layers className="h-4 w-4 text-muted-foreground" />
              {copy.catalog.modifiers}
            </h2>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowModifiers((v) => !v)}
            >
              {showModifiers ? (
                <><ChevronUp className="h-4 w-4 mr-1" />{copy.catalog.cancel}</>
              ) : (
                <><ChevronDown className="h-4 w-4 mr-1" />{copy.catalog.modifiers}</>
              )}
            </Button>
          </CardHeader>
          {showModifiers && loadState.status === "ready" && (
            <CardContent>
              <ModifierGroupsPanel
                groups={loadState.modifierGroups}
                canEdit={canCreate}
                canDelete={canDelete}
                onReload={load}
                onNotice={(msg) => showNotice(msg)}
                onError={(error) => showCatalogError(error)}
                onEditConsumption={canUpdate ? setConsumptionOption : undefined}
              />
            </CardContent>
          )}
        </Card>
      )}

      {/* ---- Category Dialog ---- */}
      <Dialog
        open={modal?.type === "category-create" || modal?.type === "category-edit"}
        onClose={() => setModal(null)}
      >
        <DialogHeader>
          <DialogTitle>
            {modal?.type === "category-edit" ? copy.catalog.editCategory : copy.catalog.newCategory}
          </DialogTitle>
          <DialogDescription>
            {modal?.type === "category-edit"
              ? copy.catalog.categoryEditDescription
              : copy.catalog.categoryCreateDescription}
          </DialogDescription>
        </DialogHeader>
        {(modal?.type === "category-create" || modal?.type === "category-edit") && (
          <CategoryForm
            initial={modal.type === "category-edit" ? modal.category : undefined}
            pending={pending}
            onCancel={() => setModal(null)}
            onSubmit={async (values) => {
              setPending(true);
              try {
                if (modal.type === "category-create") {
                  await createCategory(values);
                  showNotice(copy.catalog.categoryCreated);
                } else {
                  await updateCategory(modal.category.id, values);
                  showNotice(copy.catalog.categoryUpdated);
                }
                setModal(null);
                await load();
              } catch (error) {
                showCatalogError(error);
              } finally {
                setPending(false);
              }
            }}
          />
        )}
      </Dialog>

      {/* ---- Recipe and option ingredient dialogs ---- */}
      {recipeProduct && loadState.status === "ready" && (
        <IngredientLinesDialog
          title={copy.recipes.recipeTitle(recipeProduct.name)}
          description={copy.recipes.recipeDescription}
          ingredients={ingredientCandidates(loadState.products, recipeProduct.id)}
          load={() => getRecipe(recipeProduct.id)}
          save={(lines, key) => saveRecipe(recipeProduct.id, lines, key)}
          onClose={() => setRecipeProduct(null)}
          onSaved={(message) => showNotice(message)}
        />
      )}
      {batchRecipeProduct && loadState.status === "ready" && (
        <IngredientLinesDialog
          withYield
          title={copy.production.batchRecipeTitle(batchRecipeProduct.name)}
          description={copy.production.batchRecipeDescription}
          ingredients={ingredientCandidates(loadState.products, batchRecipeProduct.id)}
          load={() => getBatchRecipe(batchRecipeProduct.id).then((data) => ({ ...data, batchYield: data.batch_yield, costPerPiece: data.cost_per_piece }))}
          save={(lines, key, batchYield) => saveBatchRecipe(batchRecipeProduct.id, batchYield ?? 0, lines, key).then((data) => ({ ...data, batchYield: data.batch_yield, costPerPiece: data.cost_per_piece }))}
          onClose={() => setBatchRecipeProduct(null)}
          onSaved={(message) => showNotice(message)}
        />
      )}
      {consumptionOption && loadState.status === "ready" && (
        <IngredientLinesDialog
          signed
          title={copy.recipes.optionTitle(consumptionOption.name)}
          description={copy.recipes.optionDescription}
          ingredients={ingredientCandidates(loadState.products)}
          load={() => getOptionConsumption(consumptionOption.id).then((data) => ({ lines: data.lines, cost: data.cost_delta }))}
          save={(lines, key) => saveOptionConsumption(consumptionOption.id, lines, key).then((data) => ({ lines: data.lines, cost: data.cost_delta }))}
          onClose={() => setConsumptionOption(null)}
          onSaved={(message) => showNotice(message)}
        />
      )}

      {/* ---- Product Story Dialog ---- */}
      {storyProduct && (
        <ProductStoryCard
          product={storyProduct}
          open
          onClose={() => setStoryProduct(null)}
        />
      )}

      {/* ---- Product Dialog ---- */}
      <Dialog
        open={modal?.type === "product-create" || modal?.type === "product-edit"}
        onClose={() => setModal(null)}
        className="max-w-lg lg:max-w-4xl"
      >
        <DialogHeader>
          <DialogTitle>
            {modal?.type === "product-edit" ? copy.catalog.editProduct : copy.catalog.newProduct}
          </DialogTitle>
          <DialogDescription>
            {modal?.type === "product-edit"
              ? copy.catalog.productEditDescription
              : copy.catalog.productCreateDescription}
          </DialogDescription>
        </DialogHeader>
        {(modal?.type === "product-create" || modal?.type === "product-edit") && (
          <ProductForm
            initial={modal.type === "product-edit" ? modal.product : undefined}
            defaultTrackInventory={modal.type === "product-create" ? modal.defaultTrackInventory : undefined}
            categories={categories}
            availableModifierGroups={loadState.status === "ready" ? loadState.modifierGroups : []}
            defaultCategoryId={selectedCategoryId}
            pending={pending}
            onCancel={() => setModal(null)}
            onSubmit={async (values) => {
              setPending(true);
              try {
                let productId: string;
                if (modal.type === "product-create") {
                  const product = await createProduct(values);
                  productId = product.id;
                  await setProductModifierGroups(product.id, values.modifier_group_ids);
                  trackFunnelEventOnce("first_product", "first_product_created");
                  showNotice(copy.catalog.productCreated);
                } else {
                  await updateProduct(modal.product.id, values);
                  productId = modal.product.id;
                  await setProductModifierGroups(modal.product.id, values.modifier_group_ids);
                  showNotice(copy.catalog.productUpdated);
                }
                if (values.image_remove && modal.type === "product-edit") {
                  try {
                    await deleteProductImage(productId);
                  } catch {
                    showNotice(copy.catalog.productImageUploadError, "error");
                  }
                }
                if (values.image_file) {
                  try {
                    await uploadProductImage(productId, values.image_file);
                  } catch {
                    showNotice(copy.catalog.productImageUploadError, "error");
                  }
                }
                setModal(null);
                await load();
              } catch (error) {
                showCatalogError(error);
              } finally {
                setPending(false);
              }
            }}
            onDeactivate={
              canDelete && modal.type === "product-edit"
                ? () => {
                    const product = modal.product;
                    setConfirmRequest({
                      title: copy.catalog.confirmProductTitle,
                      body: copy.catalog.confirmProductBody(product.name),
                      confirmLabel: copy.catalog.confirmDeactivateAction,
                      run: async () => {
                        setPending(true);
                        try {
                          await deactivateProduct(product.id);
                          showNotice(copy.catalog.productDeactivated);
                          setModal(null);
                          await load();
                        } catch (error) {
                          showCatalogError(error);
                        } finally {
                          setPending(false);
                        }
                      },
                    });
                  }
                : undefined
            }
          />
        )}
      </Dialog>

      <ConfirmDialog
        open={confirmRequest !== null}
        title={confirmRequest?.title ?? ""}
        description={confirmRequest?.body}
        confirmLabel={confirmRequest?.confirmLabel}
        busy={pending}
        onConfirm={() => void runConfirmRequest()}
        onCancel={() => setConfirmRequest(null)}
      />

      <CatalogImportDialog
        open={showImport}
        onClose={() => setShowImport(false)}
        onImported={async (result) => {
          setShowImport(false);
          showNotice(copy.catalog.importCompleted(result.created_products));
          await load();
        }}
      />
    </ViewLayout>
  );
}

type ProductCostUpdate = {
  id: string;
  cost_price: string | null;
};

function sameCost(left: string | null | undefined, right: string): boolean {
  if (right.trim() === "") return left == null;
  if (left == null) return false;
  return Number(left) === Number(right);
}

export function ProductCostEditor({
  products,
  pending,
  onCancel,
  onSave,
}: {
  products: Product[];
  pending: boolean;
  onCancel: () => void;
  onSave: (updates: ProductCostUpdate[]) => Promise<void>;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(products.map((product) => [product.id, product.cost_price ?? ""])),
  );
  const hasInvalidCost = products.some((product) => {
    const value = drafts[product.id] ?? "";
    return value.trim() !== "" && (!/^\d+(?:\.\d{0,2})?$/.test(value) || Number(value) < 0);
  });
  const updates = products
    .filter((product) => !sameCost(product.cost_price, drafts[product.id] ?? ""))
    .map((product) => ({
      id: product.id,
      cost_price: drafts[product.id]?.trim() || null,
    }));

  return (
    <section
      aria-labelledby="product-cost-editor-title"
      className="mb-5 rounded-kova-lg border border-kova-blue/20 bg-kova-blue/[0.03] p-4"
    >
      <div className="flex items-start gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-kova-md bg-kova-blue/10 text-kova-blue">
          <CircleDollarSign className="h-5 w-5" />
        </div>
        <div>
          <h3 id="product-cost-editor-title" className="font-semibold">
            {copy.catalog.costEditorTitle}
          </h3>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {copy.catalog.costEditorBody}
          </p>
        </div>
      </div>
      <div className="mt-4 divide-y divide-kova-border overflow-hidden rounded-kova-md border border-kova-border bg-white">
        {products.map((product) => {
          const value = drafts[product.id] ?? "";
          const invalid =
            value.trim() !== "" && (!/^\d+(?:\.\d{0,2})?$/.test(value) || Number(value) < 0);
          return (
            <div
              key={product.id}
              className="grid gap-3 px-3 py-3 sm:grid-cols-[minmax(0,1fr)_130px_150px] sm:items-center"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">{product.name}</p>
                <p className="text-xs text-muted-foreground">{product.sku ?? "—"}</p>
              </div>
              <div className="text-sm sm:text-right">
                <span className="text-xs text-muted-foreground sm:block">
                  {copy.catalog.salePrice}
                </span>
                <span className="font-semibold tabular-nums">{formatMoney(product.price_amount)}</span>
              </div>
              <div>
                <Label className="sr-only" htmlFor={`product-cost-${product.id}`}>
                  {copy.catalog.productCost} · {product.name}
                </Label>
                <Input
                  id={`product-cost-${product.id}`}
                  type="number"
                  inputMode="decimal"
                  step="0.01"
                  min="0"
                  placeholder={copy.catalog.productCostMissing}
                  value={value}
                  onChange={(event) =>
                    setDrafts((current) => ({
                      ...current,
                      [product.id]: event.target.value.replace(/^-/, ""),
                    }))
                  }
                  aria-invalid={invalid ? "true" : undefined}
                />
              </div>
            </div>
          );
        })}
      </div>
      {hasInvalidCost && (
        <p className="mt-2 text-sm text-destructive">{copy.catalog.productCostInvalid}</p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={pending}>
          {copy.catalog.cancel}
        </Button>
        <Button
          type="button"
          onClick={() => void onSave(updates)}
          disabled={pending || hasInvalidCost || updates.length === 0}
        >
          {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          {copy.catalog.saveCosts}
        </Button>
      </div>
    </section>
  );
}

/* ======================================================================
   ModifierGroupsPanel
   ====================================================================== */

function ModifierGroupsPanel({
  groups,
  canEdit,
  canDelete,
  onReload,
  onNotice,
  onError,
  onEditConsumption,
}: {
  groups: ModifierGroup[];
  canEdit: boolean;
  canDelete: boolean;
  onReload: () => Promise<void>;
  onNotice: (msg: string) => void;
  onError: (error: unknown) => void;
  onEditConsumption?: (option: { id: string; name: string }) => void;
}) {
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupRequired, setNewGroupRequired] = useState(false);
  const [addingGroup, setAddingGroup] = useState(false);
  const [newOptions, setNewOptions] = useState<Record<string, { name: string; delta: string }>>({});
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const runConfirmRequest = useCallback(async () => {
    if (!confirmRequest) return;
    setConfirmBusy(true);
    try {
      await confirmRequest.run();
    } finally {
      setConfirmBusy(false);
      setConfirmRequest(null);
    }
  }, [confirmRequest]);

  const handleCreateGroup = async (e: FormEvent) => {
    e.preventDefault();
    if (!newGroupName.trim()) return;
    setAddingGroup(true);
    try {
      await createModifierGroup({ name: newGroupName.trim(), is_required: newGroupRequired, min_selections: newGroupRequired ? 1 : 0 });
      onNotice(copy.catalog.modifierGroupCreated);
      setNewGroupName("");
      setNewGroupRequired(false);
      await onReload();
    } catch (error) {
      onError(error);
    } finally {
      setAddingGroup(false);
    }
  };

  const handleAddOption = async (groupId: string) => {
    const o = newOptions[groupId];
    if (!o?.name.trim()) return;
    try {
      await createModifierOption(groupId, { name: o.name.trim(), price_delta: o.delta || "0" });
      onNotice(copy.catalog.optionAdded);
      setNewOptions((prev) => ({ ...prev, [groupId]: { name: "", delta: "" } }));
      await onReload();
    } catch (error) {
      onError(error);
    }
  };

  return (
    <div className="space-y-4">
      {groups.length === 0 && (
        <p className="text-sm text-muted-foreground text-center py-4">
          {copy.catalog.noModifierGroups}
        </p>
      )}

      {groups.map((group) => (
        <div key={group.id} className="rounded-kova-md border border-kova-border p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-sm">{group.name}</span>
              {group.is_required && (
                <Badge variant="warning">{copy.catalog.required}</Badge>
              )}
            </div>
            {canDelete && (
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-destructive hover:text-destructive"
                aria-label={copy.catalog.deactivateGroupLabel(group.name)}
                onClick={() =>
                  setConfirmRequest({
                    title: copy.catalog.confirmModifierGroupTitle,
                    body: copy.catalog.confirmModifierGroupBody(group.name),
                    confirmLabel: copy.catalog.confirmDeactivateAction,
                    run: async () => {
                      try {
                        await deactivateModifierGroup(group.id);
                        onNotice(copy.catalog.modifierGroupDeactivated);
                        await onReload();
                      } catch (error) {
                        onError(error);
                      }
                    },
                  })
                }
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>

          {/* Options list */}
          <div className="space-y-1.5">
            {group.options.map((opt) => (
              <div
                key={opt.id}
                className="flex items-center gap-2 text-sm px-2 py-1 rounded-kova-sm hover:bg-kova-mist/60 group/opt"
              >
                <span className="flex-1">{opt.name}</span>
                {parseFloat(opt.price_delta) > 0 && (
                  <span className="text-xs text-muted-foreground">
                    {formatMoneyDelta(opt.price_delta)}
                  </span>
                )}
                {onEditConsumption && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-9 w-9 lg:h-7 lg:w-7"
                    aria-label={copy.recipes.optionAction(opt.name)}
                    onClick={() => onEditConsumption({ id: opt.id, name: opt.name })}
                  >
                    <ChefHat className="h-3.5 w-3.5" />
                  </Button>
                )}
                {canDelete && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-9 w-9 lg:h-7 lg:w-7 opacity-100 lg:opacity-60 lg:group-hover/opt:opacity-100 lg:focus-within:opacity-100 transition-opacity text-destructive hover:text-destructive"
                    aria-label={copy.catalog.deactivateOptionLabel(opt.name)}
                    onClick={() =>
                      setConfirmRequest({
                        title: copy.catalog.confirmModifierOptionTitle,
                        body: copy.catalog.confirmModifierOptionBody(opt.name),
                        confirmLabel: copy.catalog.confirmRemoveAction,
                        run: async () => {
                          try {
                            await deactivateModifierOption(group.id, opt.id);
                            onNotice(copy.catalog.optionDeactivated);
                            await onReload();
                          } catch (error) {
                            onError(error);
                          }
                        },
                      })
                    }
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                )}
              </div>
            ))}
          </div>

          {/* Add option inline */}
          {canEdit && (
            <div className="flex items-center gap-2 pt-1">
              <Input
                type="text"
                placeholder={copy.catalog.optionName}
                value={newOptions[group.id]?.name ?? ""}
                onChange={(e) =>
                  setNewOptions((prev) => ({
                    ...prev,
                    [group.id]: { ...prev[group.id], name: e.target.value, delta: prev[group.id]?.delta ?? "" },
                  }))
                }
                className="flex-1"
              />
              <Input
                type="number"
                inputMode="decimal"
                placeholder={copy.catalog.priceDelta}
                step="0.01"
                min="0"
                value={newOptions[group.id]?.delta ?? ""}
                onChange={(e) =>
                  setNewOptions((prev) => ({
                    ...prev,
                    [group.id]: { ...prev[group.id], delta: e.target.value, name: prev[group.id]?.name ?? "" },
                  }))
                }
                className="w-28"
              />
              <Button variant="outline" size="sm" onClick={() => void handleAddOption(group.id)}>
                <Plus className="h-3.5 w-3.5 mr-1" />
                {copy.catalog.newOption}
              </Button>
            </div>
          )}
        </div>
      ))}

      {/* Create new modifier group form */}
      {canEdit && (
        <form onSubmit={(e) => void handleCreateGroup(e)} className="flex items-center gap-3 pt-2">
          <Input
            type="text"
            placeholder={copy.catalog.modifierGroupName}
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            className="flex-1"
          />
          <label className="flex items-center gap-1.5 text-sm whitespace-nowrap">
            <input
              type="checkbox"
              checked={newGroupRequired}
              onChange={(e) => setNewGroupRequired(e.target.checked)}
              className="rounded border-input"
            />
            {copy.catalog.required}
          </label>
          <Button type="submit" size="sm" disabled={addingGroup || !newGroupName.trim()}>
            <Plus className="h-4 w-4 mr-1" />
            {copy.catalog.newModifierGroup}
          </Button>
        </form>
      )}

      <ConfirmDialog
        open={confirmRequest !== null}
        title={confirmRequest?.title ?? ""}
        description={confirmRequest?.body}
        confirmLabel={confirmRequest?.confirmLabel}
        busy={confirmBusy}
        onConfirm={() => void runConfirmRequest()}
        onCancel={() => setConfirmRequest(null)}
      />
    </div>
  );
}

/* ======================================================================
   CategoryForm (renders inside Dialog)
   ====================================================================== */

type CategoryFormValues = {
  name: string;
  description: string | null;
  sort_order: number;
};

function CategoryForm({
  initial,
  pending,
  onCancel,
  onSubmit,
}: {
  initial?: Category;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (values: CategoryFormValues) => Promise<void>;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [sortOrder, setSortOrder] = useState(String(initial?.sort_order ?? 0));

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void onSubmit({
      name: name.trim(),
      description: description.trim() || null,
      sort_order: Number(sortOrder),
    });
  };

  return (
    <form onSubmit={handleSubmit} aria-label="Formulario de categoría" className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="cat-name">{copy.catalog.categoryName}</Label>
        <Input
          id="cat-name"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={120}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="cat-desc">{copy.catalog.categoryDescription}</Label>
        <Input
          id="cat-desc"
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={500}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="cat-sort">{copy.catalog.sortOrder}</Label>
        <Input
          id="cat-sort"
          type="number"
          inputMode="numeric"
          value={sortOrder}
          onChange={(e) => setSortOrder(e.target.value)}
          min={0}
        />
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>
          {copy.catalog.cancel}
        </Button>
        <Button type="submit" disabled={pending || !name.trim()}>
          {copy.catalog.saveCategory}
        </Button>
      </DialogFooter>
    </form>
  );
}

/* ======================================================================
   ProductForm (renders inside Dialog)
   ====================================================================== */

/** Ingredients first; lot-tracked products are not usable in recipes yet. */
function ingredientCandidates(products: Product[], excludeId?: string): Product[] {
  return products
    .filter((product) => product.is_active && !product.track_lots && product.id !== excludeId)
    .sort((a, b) => Number(isSellable(a)) - Number(isSellable(b)) || a.name.localeCompare(b.name, "es-MX"));
}

type ProductFormValues = {
  name: string;
  description: string | null;
  sku: string | null;
  barcode: string | null;
  price_amount: string;
  cost_price: string | null;
  category_id: string | null;
  track_lots: boolean;
  rotation_label: "consumo_preferente" | "fecha_objetivo";
  rotation_days: number | null;
  expiry_days: number | null;
  track_inventory: boolean;
  is_sellable: boolean;
  stock_unit: StockUnit;
  purchase_unit_label: string | null;
  purchase_unit_quantity: number | null;
  prep_station_id?: string | null;
  low_stock_threshold: number | null;
  modifier_group_ids: string[];
  image_file: File | null;
  image_remove: boolean;
  image_position_x: number;
  image_position_y: number;
  image_zoom: number;
};

const PRODUCT_IMAGE_ALLOWED = ["image/png", "image/jpeg", "image/webp"];

function persistedImagePosition(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.min(Math.max(Math.round(value), 0), 100);
}

function FormSection({ title, hint, icon, children }: { title: string; hint?: string; icon?: LucideIcon; children: ReactNode }) {
  return (
    <section className="space-y-3 border-t border-kova-border pt-4 first:border-t-0 first:pt-0">
      <div className="flex items-start gap-2.5">
        {icon && <SectionHeadingIcon icon={icon} />}
        <div className="min-w-0">
          <h3 className={cn("text-xs font-semibold uppercase tracking-[0.12em] text-kova-tertiary", icon && "pt-1.5")}>{title}</h3>
          {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

export function ProductForm({
  initial,
  defaultTrackInventory = false,
  categories,
  availableModifierGroups,
  defaultCategoryId,
  pending,
  onCancel,
  onSubmit,
  onDeactivate,
}: {
  initial?: Product;
  defaultTrackInventory?: boolean;
  categories: Category[];
  availableModifierGroups: ModifierGroup[];
  defaultCategoryId: string | null;
  pending: boolean;
  onCancel: () => void;
  onSubmit: (values: ProductFormValues) => Promise<void>;
  onDeactivate?: () => void | Promise<void>;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [sku, setSku] = useState(initial?.sku ?? "");
  const [barcode, setBarcode] = useState(initial?.barcode ?? "");
  const [price, setPrice] = useState(initial?.price_amount ?? "");
  const [cost, setCost] = useState(initial?.cost_price ?? "");
  const [categoryId, setCategoryId] = useState(
    initial?.category_id ?? defaultCategoryId ?? "",
  );
  const [trackLots, setTrackLots] = useState(initial?.track_lots ?? false);
  const [rotationLabel, setRotationLabel] = useState<"consumo_preferente" | "fecha_objetivo">(initial?.rotation_label ?? "consumo_preferente");
  const [rotationDays, setRotationDays] = useState(initial?.rotation_days != null ? String(initial.rotation_days) : "");
  const [expiryDays, setExpiryDays] = useState(initial?.expiry_days != null ? String(initial.expiry_days) : "");
  const [trackInventory, setTrackInventory] = useState(initial?.track_inventory ?? defaultTrackInventory);
  const [threshold, setThreshold] = useState(
    initial?.low_stock_threshold != null ? String(initial.low_stock_threshold) : defaultTrackInventory ? "5" : "",
  );
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>(
    initial?.modifier_groups?.map((g) => g.id) ?? [],
  );
  const [sellable, setSellable] = useState(initial ? isSellable(initial) : true);
  const [prepStationId, setPrepStationId] = useState(initial?.prep_station_id ?? "");
  const [prepStations, setPrepStations] = useState<PrepStation[] | null>(null);
  useEffect(() => {
    let current = true;
    listPrepStations().then((rows) => { if (current) setPrepStations(rows); }).catch(() => { if (current) setPrepStations(null); });
    return () => { current = false; };
  }, []);
  const [stockUnit, setStockUnit] = useState<StockUnit>(stockUnitOf(initial));
  const [purchaseLabel, setPurchaseLabel] = useState(initial?.purchase_unit_label ?? "");
  const [purchaseQuantity, setPurchaseQuantity] = useState(
    initial?.purchase_unit_quantity != null ? String(initial.purchase_unit_quantity) : "",
  );
  const { toast } = useToast();
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(initial?.image_url ?? null);
  const [imageRemoved, setImageRemoved] = useState(false);
  const [imagePositionX, setImagePositionX] = useState(initial?.image_position_x ?? 50);
  const [imagePositionY, setImagePositionY] = useState(initial?.image_position_y ?? 50);
  const [imageZoom, setImageZoom] = useState(initial?.image_zoom ?? 1.0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const toggleGroup = (groupId: string) => {
    setSelectedGroupIds((prev) =>
      prev.includes(groupId) ? prev.filter((id) => id !== groupId) : [...prev, groupId],
    );
  };

  const handleImagePick = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (!file) return;
    if (!PRODUCT_IMAGE_ALLOWED.includes(file.type)) {
      toast(copy.catalog.productImageInvalidType, "error");
      return;
    }
    let prepared = file;
    try {
      prepared = await compressImage(file);
    } catch {
      // fall back to original; backend still enforces a size cap
    }
    setImageFile(prepared);
    setImagePreview(URL.createObjectURL(prepared));
    setImageRemoved(false);
  };

  const handleImageRemove = () => {
    setImageFile(null);
    setImagePreview(null);
    setImageRemoved(true);
  };

  const priceNum = Number(price);
  const priceError =
    price.trim() === ""
      ? null
      : Number.isNaN(priceNum)
        ? copy.catalog.productPriceInvalid
        : priceNum < 0
          ? copy.catalog.productPriceNegative
          : null;
  const costNum = Number(cost);
  const costError =
    cost.trim() === ""
      ? null
      : Number.isNaN(costNum) || !/^\d+(?:\.\d{0,2})?$/.test(cost)
        ? copy.catalog.productCostInvalid
        : costNum < 0
          ? copy.catalog.productCostNegative
          : null;

  const purchaseUnitsValue = Number(purchaseQuantity);
  const purchaseIncomplete =
    Boolean(purchaseLabel.trim()) !== Boolean(purchaseQuantity.trim()) ||
    (purchaseQuantity.trim() !== "" && (!Number.isInteger(purchaseUnitsValue) || purchaseUnitsValue < 1));
  const purchaseUnit = !purchaseIncomplete && purchaseLabel.trim() ? purchaseLabel.trim() : null;
  const changeStockUnit = (unit: StockUnit) => {
    setStockUnit(unit);
    // A litre or a kilo is the usual way to buy what is counted in ml or g.
    if (unit !== "pza" && !purchaseLabel.trim() && !purchaseQuantity.trim()) {
      setPurchaseLabel(unit === "ml" ? "Litro" : "Kilo");
      setPurchaseQuantity("1000");
    }
  };

  // Say why "Guardar" is disabled instead of only greying it out.
  const missingRequired = [
    ...(!name.trim() ? [copy.catalog.productName.toLowerCase()] : []),
    ...(sellable && !price ? [copy.catalog.productPrice.toLowerCase()] : []),
  ];

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const effectivePrice = sellable ? price : price.trim() || "0.00";
    const effectivePriceNum = Number(effectivePrice);
    if (effectivePrice.trim() === "" || Number.isNaN(effectivePriceNum) || effectivePriceNum < 0 || costError || purchaseIncomplete) {
      return;
    }
    if (/<[^>]+>/.test(name)) {
      return;
    }
    void onSubmit({
      name: name.trim(),
      description: description.trim() || null,
      sku: sku.trim() || null,
      barcode: barcode.trim() || null,
      price_amount: effectivePrice,
      cost_price: cost.trim() || null,
      category_id: categoryId || null,
      track_inventory: trackInventory,
      is_sellable: sellable,
      stock_unit: stockUnit,
      purchase_unit_label: purchaseUnit,
      purchase_unit_quantity: purchaseUnit ? purchaseUnitsValue : null,
      // Only when stations exist: otherwise the product keeps what it had.
      ...(prepStations?.length ? { prep_station_id: sellable && prepStationId ? prepStationId : null } : {}),
      track_lots: trackLots && trackInventory,
      rotation_label: rotationLabel,
      rotation_days: rotationDays ? Number(rotationDays) : null,
      expiry_days: expiryDays ? Number(expiryDays) : null,
      low_stock_threshold: trackInventory && threshold ? Number(threshold) : null,
      modifier_group_ids: sellable ? selectedGroupIds : [],
      image_file: imageFile,
      image_remove: imageRemoved && !imageFile,
      image_position_x: persistedImagePosition(imagePositionX),
      image_position_y: persistedImagePosition(imagePositionY),
      image_zoom: imageZoom,
    });
  };

  return (
    <div className={cn("grid items-start gap-5", sellable && "lg:grid-cols-[minmax(0,1fr)_17rem]")}>
    {/* Ingredients never reach Caja or the menu, so there is nothing to preview. */}
    {sellable && <ProductPreview
      className="lg:order-last"
      name={name}
      description={description}
      price={price}
      imageUrl={imagePreview}
      imagePositionX={imagePositionX}
      imagePositionY={imagePositionY}
      imageZoom={imageZoom}
      trackInventory={trackInventory}
      lowStockThreshold={threshold}
      modifierGroupNames={availableModifierGroups.filter((group) => selectedGroupIds.includes(group.id)).map((group) => group.name)}
      categoryId={categoryId || null}
    />}
    <form onSubmit={handleSubmit} aria-label="Formulario de producto" className="min-w-0 space-y-4">
      <FormSection title={copy.catalog.productSectionEssentials} icon={Tag}>
        <div className="space-y-2">
          <SegmentedControl
            ariaLabel={copy.catalog.productKindLabel}
            options={[
              { value: "sellable", label: copy.catalog.productKindSellable },
              { value: "ingredient", label: copy.catalog.productKindIngredient },
            ]}
            value={sellable ? "sellable" : "ingredient"}
            onValueChange={(kind) => {
              setSellable(kind === "sellable");
              if (kind === "ingredient") setTrackInventory(true);
            }}
          />
          {!sellable && <p className="text-xs text-muted-foreground">{copy.catalog.productKindIngredientHint}</p>}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-2 sm:col-span-2">
          <Label htmlFor="prod-name">{copy.catalog.productName}</Label>
          <Input
            id="prod-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={160}
            aria-invalid={/<[^>]+>/.test(name) ? "true" : undefined}
            aria-describedby={/<[^>]+>/.test(name) ? "prod-name-error" : undefined}
          />
          {/<[^>]+>/.test(name) && (
            <p id="prod-name-error" className="text-xs text-destructive">
              {copy.catalog.productNameNoHtml}
            </p>
          )}
        </div>
        {sellable && <div className="space-y-2">
          <Label htmlFor="prod-price">{copy.catalog.productPrice}</Label>
          <Input
            id="prod-price"
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            value={price}
            onChange={(e) => setPrice(e.target.value.replace(/^-/, ""))}
            aria-invalid={priceError ? "true" : undefined}
            aria-describedby={priceError ? "prod-price-error" : undefined}
            required
          />
          {priceError && (
            <p id="prod-price-error" className="text-xs text-destructive">
              {priceError}
            </p>
          )}
        </div>}
        <div className="space-y-2">
          <Label htmlFor="prod-cat">{copy.catalog.productCategory}</Label>
          <Select
            id="prod-cat"
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
          >
            <option value="">&mdash;</option>
            {categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.name}
              </option>
            ))}
          </Select>
        </div>
        {sellable && prepStations?.length ? (
          <div className="space-y-2">
            <Label htmlFor="prod-prep-station">Estación de preparación</Label>
            <Select id="prod-prep-station" value={prepStationId} onChange={(e) => setPrepStationId(e.target.value)} aria-describedby="prod-prep-station-hint">
              <option value="">No se prepara</option>
              {prepStations.map((station) => <option key={station.id} value={station.id}>{station.name}</option>)}
              {prepStationId && !prepStations.some((station) => station.id === prepStationId) ? <option value={prepStationId} disabled>Estación desactivada</option> : null}
            </Select>
            <p id="prod-prep-station-hint" className="text-xs text-muted-foreground">Al cobrarlo en Caja aparece en Preparación con el número del día.</p>
          </div>
        ) : null}
        </div>
      </FormSection>
      <FormSection title={copy.catalog.productSectionUnits} hint={copy.catalog.productSectionUnitsHint} icon={Scale}>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="prod-stock-unit">{copy.catalog.stockUnit}</Label>
            <Select
              id="prod-stock-unit"
              value={stockUnit}
              onChange={(e) => changeStockUnit(e.target.value as StockUnit)}
            >
              {STOCK_UNITS.map((unit) => <option key={unit} value={unit}>{stockUnitLabels[unit]}</option>)}
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="prod-purchase-label">{copy.catalog.purchaseUnitLabel}</Label>
            <Input
              id="prod-purchase-label"
              value={purchaseLabel}
              maxLength={40}
              placeholder={copy.catalog.purchaseUnitLabelPlaceholder}
              onChange={(e) => setPurchaseLabel(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="prod-purchase-quantity">{copy.catalog.purchaseUnitQuantity(stockUnit)}</Label>
            <Input
              id="prod-purchase-quantity"
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={purchaseQuantity}
              onChange={(e) => setPurchaseQuantity(e.target.value.replace(/^-/, ""))}
              aria-invalid={purchaseIncomplete ? "true" : undefined}
              aria-describedby="prod-purchase-help"
            />
          </div>
        </div>
        <p id="prod-purchase-help" className={cn("text-xs", purchaseIncomplete ? "text-destructive" : "text-muted-foreground")} aria-live="polite">
          {purchaseIncomplete
            ? copy.catalog.purchaseUnitIncomplete
            : purchaseUnit
              ? copy.catalog.purchaseUnitHint(purchaseUnit, formatStockQuantity(purchaseUnitsValue, stockUnit))
              : null}
        </p>
      </FormSection>
      <FormSection title={copy.catalog.productSectionPhoto} icon={ImageIcon}>
      <div className="space-y-2">
        <Label>{copy.catalog.productImage}</Label>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlus className="mr-1 h-4 w-4" />
            {copy.catalog.productImageUpload}
          </Button>
          {imagePreview && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleImageRemove}
            >
              <XIcon className="mr-1 h-4 w-4" />
              {copy.catalog.productImageRemove}
            </Button>
          )}
        </div>
        {!imagePreview && (
          <p className="text-xs text-muted-foreground">{copy.catalog.productImageHint}</p>
        )}
        {imagePreview && (
          <ImagePositionEditor
            src={imagePreview}
            positionX={imagePositionX}
            positionY={imagePositionY}
            zoom={imageZoom}
            onPositionChange={(x, y) => { setImagePositionX(x); setImagePositionY(y); }}
            onZoomChange={setImageZoom}
          />
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          aria-label={copy.catalog.productImageUpload}
          onChange={handleImagePick}
        />
      </div>
      </FormSection>
      <FormSection title={copy.catalog.productSectionDetails} hint={copy.catalog.productSectionDetailsHint} icon={ScanBarcode}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-2">
          <Label htmlFor="prod-cost">{purchaseUnit ? copy.catalog.productCostPer(purchaseUnit) : copy.catalog.productCost}</Label>
          <Input
            id="prod-cost"
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0"
            value={cost}
            onChange={(e) => setCost(e.target.value.replace(/^-/, ""))}
            aria-invalid={costError ? "true" : undefined}
            aria-describedby={costError ? "prod-cost-error" : "prod-cost-hint"}
          />
          {costError ? (
            <p id="prod-cost-error" className="text-xs text-destructive">{costError}</p>
          ) : (
            <p id="prod-cost-hint" className="text-xs text-muted-foreground">
              {copy.catalog.productCostHint}
            </p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor="prod-sku">{copy.catalog.productSku}</Label>
          <Input
            id="prod-sku"
            type="text"
            value={sku}
            onChange={(e) => setSku(e.target.value)}
            maxLength={100}
            aria-describedby="prod-sku-help"
          />
          {!sku.trim() && (
            <p id="prod-sku-help" className="text-xs text-muted-foreground">
              {copy.catalog.productSkuAutoHint}
            </p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor="prod-barcode">Código de barras</Label>
          <Input id="prod-barcode" value={barcode} onChange={(e) => setBarcode(e.target.value)} maxLength={100} pattern="[!-~]+" />
          <p className="text-xs text-muted-foreground">Escanea o captura el código del empaque. Conserva los ceros iniciales.</p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="prod-desc">{copy.catalog.productDescription}</Label>
          <Input
            id="prod-desc"
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={1000}
          />
        </div>
        </div>
      </FormSection>

      {/* Track inventory */}
      <div className="space-y-3">
        <label className="flex items-center gap-2 text-sm font-medium cursor-pointer">
          <input
            type="checkbox"
            checked={trackInventory}
            onChange={(e) => setTrackInventory(e.target.checked)}
            className="rounded border-input"
          />
          {copy.catalog.trackInventory}
        </label>
        {trackInventory && (
          <div className="space-y-2 pl-6">
            <Label htmlFor="prod-threshold">{copy.catalog.lowStockThreshold}</Label>
            <Input
              id="prod-threshold"
              type="number"
              inputMode="numeric"
              min="0"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
              className="w-32"
              aria-describedby="prod-threshold-help"
            />
            <p id="prod-threshold-help" className="text-xs text-muted-foreground">
              {copy.catalog.lowStockThresholdHint}
            </p>
          </div>
        )}
      </div>

      {trackInventory && <fieldset className="space-y-3 rounded-lg border p-4">
        <legend className="px-1 text-sm font-semibold">Lotes y fechas</legend>
        <label className="flex min-h-11 items-center gap-2"><input type="checkbox" checked={trackLots} onChange={e => setTrackLots(e.target.checked)} />Controlar por lotes</label>
        <p className="text-xs text-muted-foreground">Las unidades actuales se conservarán como lote y fecha desconocidos. Para desactivar, todas las sucursales deben estar en cero y sin reservas.</p>
        {trackLots && <>
          <Label htmlFor="prod-rotation-label">Fecha de rotación</Label><Select id="prod-rotation-label" value={rotationLabel} onChange={e => setRotationLabel(e.target.value as "consumo_preferente" | "fecha_objetivo")}><option value="consumo_preferente">Consumo preferente</option><option value="fecha_objetivo">Fecha objetivo</option></Select>
          <Label htmlFor="prod-rotation-days">Días desde elaboración para sugerir esa fecha</Label><Input id="prod-rotation-days" type="number" min={1} max={36500} step={1} value={rotationDays} onChange={e => setRotationDays(e.target.value)} />
          <Label htmlFor="prod-expiry-days">Días desde elaboración para sugerir caducidad</Label><Input id="prod-expiry-days" type="number" min={1} max={36500} step={1} value={expiryDays} onChange={e => setExpiryDays(e.target.value)} />
          <p className="text-xs text-muted-foreground">Deja una duración vacía si no aplica. Kova sugerirá fechas para nuevos lotes y podrás confirmarlas o cambiarlas. Las fechas vencidas generan avisos; no bloquean la venta.</p>
        </>}
      </fieldset>}

      {/* Modifier groups */}
      {sellable && availableModifierGroups.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">{copy.catalog.assignedModifierGroups}</legend>
          <div className="space-y-1.5 rounded-md border p-3">
            {availableModifierGroups.map((group) => (
              <label
                key={group.id}
                className="flex items-center gap-2 text-sm cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={selectedGroupIds.includes(group.id)}
                  onChange={() => toggleGroup(group.id)}
                  className="rounded border-input"
                />
                <span>{group.name}</span>
                {group.is_required && (
                  <Badge variant="warning" className="text-[10px] px-1.5 py-0">
                    {copy.catalog.required}
                  </Badge>
                )}
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <DialogFooter>
        {onDeactivate && (
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            onClick={() => void onDeactivate()}
            className="mr-auto"
          >
            <Trash2 className="h-4 w-4 mr-1" />
            {copy.catalog.deactivate}
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onCancel}>
          {copy.catalog.cancel}
        </Button>
        <Button
          type="submit"
          disabled={pending || missingRequired.length > 0}
          aria-describedby={missingRequired.length > 0 ? "prod-save-missing" : undefined}
        >
          {copy.catalog.saveProduct}
        </Button>
      </DialogFooter>
      {missingRequired.length > 0 && (
        <p id="prod-save-missing" className="text-right text-xs text-muted-foreground">
          {copy.catalog.productSaveMissing(missingRequired.join(" y "))}
        </p>
      )}
    </form>
    </div>
  );
}
