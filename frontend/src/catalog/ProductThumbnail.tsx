import { useState } from "react";
import { Package, RefreshCw } from "lucide-react";
import { copy } from "@/i18n/messages";
import { ProductMonogram } from "@/components/ProductMonogram";
import { cn } from "@/lib/utils";
import type { Product } from "./types";
import { productImageSrc, productImageSrcSet, productImageStyle } from "./imageUrl";

type ThumbnailProduct = Pick<Product,
  "name" | "image_url" | "image_position_x" | "image_position_y" | "image_zoom"> & { category_id?: string | null };

type ThumbnailProps = {
  product: ThumbnailProduct;
  /** `tile` fills its gallery card (4:3) and requests a larger photo. */
  variant?: "row" | "tile";
  /** Without a photo: the category monogram Caja uses, or the neutral icon. */
  placeholder?: "icon" | "monogram";
};

export function ProductThumbnail(props: ThumbnailProps) {
  return <Thumbnail key={props.product.image_url ?? "missing"} {...props} />;
}

function Thumbnail({ product, variant = "row", placeholder = "icon" }: ThumbnailProps) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const tile = variant === "tile";
  return (
    <div className={cn("relative flex items-center justify-center overflow-hidden bg-kova-mist",
      tile ? "aspect-[4/3] w-full" : "h-12 w-12 rounded-kova-md lg:h-11 lg:w-11")}>
      {!product.image_url ? <>
        {placeholder === "monogram"
          ? <ProductMonogram name={product.name} seed={product.category_id ?? null} className={tile ? "h-full w-full text-3xl" : "h-full w-full rounded-kova-md text-sm"} />
          : <Package aria-hidden="true" className="h-8 w-8 text-muted-foreground/60" />}
        <span className="sr-only">Sin fotografía</span>
      </> : failed ? <button
        type="button"
        aria-label={`Volver a cargar la foto de ${product.name}`}
        title="Fotografía no disponible. Volver a cargar"
        onClick={event => {
          event.stopPropagation();
          setLoaded(false);
          setFailed(false);
          setAttempt(current => current + 1);
        }}
        className="flex h-full w-full items-center justify-center rounded-kova-md text-muted-foreground hover:text-kova-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <RefreshCw aria-hidden="true" className="h-5 w-5" />
      </button> : <>
        {!loaded && <span className="absolute inset-0 animate-pulse bg-kova-border/40 motion-reduce:animate-none">
          <span className="sr-only">{`Cargando fotografía de ${product.name}`}</span>
        </span>}
        <img
          key={attempt}
          src={productImageSrc(product.image_url, tile ? 400 : 160)}
          srcSet={productImageSrcSet(product.image_url)}
          sizes={tile ? "(min-width: 1024px) 240px, 50vw" : "(min-width: 1024px) 44px, 48px"}
          width={tile ? 400 : 48}
          height={tile ? 300 : 48}
          alt={copy.catalog.productImageAlt(product.name)}
          className={`h-full w-full ${loaded ? "" : "opacity-0"}`}
          style={productImageStyle(product)}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      </>}
    </div>
  );
}
