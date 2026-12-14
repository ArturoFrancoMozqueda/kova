import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { listCategories, listProducts } from "./api";
import CatalogView from "./CatalogView";
import type { Product } from "./types";

const auth = vi.hoisted(() => ({ state: {
  status: "authenticated", tenantId: "tenant-gallery", tenantName: "Mi negocio",
  sessionMode: "online", user: { id: "user-gallery", email: "owner@example.com", role: "owner" },
} }));
vi.mock("@/auth/useAuth", () => ({ useAuth: () => auth, useOptionalAuth: () => auth }));
vi.mock("@/auth/AuthContext", () => ({ useAuthContext: () => auth }));
vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  listCategories: vi.fn(async () => []),
  listProducts: vi.fn(async () => []),
  listModifierGroups: vi.fn(async () => []),
}));

const base: Product = {
  id: "p", tenant_id: "tenant-gallery", category_id: "cat-bebidas", name: "Latte", description: null, sku: null,
  price_amount: "45.00", cost_price: "12.00", track_inventory: false, low_stock_threshold: null, is_active: true,
  modifier_groups: [], image_url: null, image_position_x: 50, image_position_y: 50, image_zoom: 1,
};
const products: Product[] = [
  { ...base, id: "latte", name: "Latte mediano", image_url: "/api/v1/catalog/products/latte/image?v=1" },
  { ...base, id: "te", name: "Té verde" },
  { ...base, id: "galleta", name: "Galleta de avena", category_id: null },
  // Ingredients never reach Caja or the menu, so they do not need a photo.
  { ...base, id: "leche", name: "Leche entera", price_amount: "0.00", cost_price: "25.00", track_inventory: true, is_sellable: false },
];

function host() {
  render(<MemoryRouter initialEntries={["/catalog"]}><ToastProvider><Routes>
    <Route path="/catalog" element={<CatalogView />} />
  </Routes></ToastProvider></MemoryRouter>);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  auth.state.user.role = "owner";
  vi.mocked(listCategories).mockResolvedValue([{ id: "cat-bebidas", tenant_id: "tenant-gallery", name: "Bebidas", description: null, sort_order: 0, is_active: true }]);
  vi.mocked(listProducts).mockResolvedValue(products);
});

describe("catalog photos and views", () => {
  it("measures photo coverage of sellable products and filters the ones without photo", async () => {
    host();
    expect(await screen.findByText("Con foto 1 de 3")).toBeVisible();
    expect(screen.getByRole("meter", { name: "Productos activos con foto" })).toHaveAttribute("aria-valuenow", "1");
    const chip = screen.getByRole("button", { name: "Sin foto (2)" });
    expect(chip).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("heading", { name: "Té verde" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Galleta de avena" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Latte mediano" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Leche entera" })).not.toBeInTheDocument();
    fireEvent.click(chip);
    expect(screen.getByRole("heading", { name: "Latte mediano" })).toBeVisible();
  });

  it("switches to a remembered gallery with category monograms for products without photo", async () => {
    host();
    fireEvent.click(await screen.findByRole("radio", { name: "Galería" }));
    expect(localStorage.getItem("kova-catalog-product-view")).toBe("gallery");
    const gallery = screen.getByRole("list", { name: "Productos" });
    const tea = within(gallery).getAllByRole("listitem").find(item => item.textContent?.includes("Té verde"))!;
    expect(within(tea).getByTestId("product-monogram")).toHaveTextContent("TV");
    expect(within(tea).getByText("Sin foto", { exact: true })).toBeVisible();
    const cookie = within(gallery).getAllByRole("listitem").find(item => item.textContent?.includes("Galleta"))!;
    // Same tint rule as Caja: a category color, neutral ink without category.
    expect(within(cookie).getByTestId("product-monogram")).toHaveStyle({ color: "color-mix(in srgb, var(--kova-ink) 70%, black)" });
    expect(within(gallery).getByRole("img", { name: "Imagen de Latte mediano" })).toHaveAttribute("src", expect.stringContaining("w=400"));
  });

  it("opens in the remembered view", async () => {
    localStorage.setItem("kova-catalog-product-view", "gallery");
    host();
    expect(await screen.findByRole("list", { name: "Productos" })).toBeVisible();
    expect(screen.getByRole("radio", { name: "Galería" })).toHaveAttribute("aria-checked", "true");
  });

  it("shows a labelled Editar and groups the remaining actions in a labelled menu", async () => {
    host();
    const edit = await screen.findByRole("button", { name: "Editar Té verde" });
    expect(edit).toHaveTextContent("Editar");
    expect(screen.getByText("Costo", { exact: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Más acciones de Té verde" }));
    const actions = screen.getByRole("group", { name: "Más acciones de Té verde" });
    expect(within(actions).getByRole("button", { name: "Ver historia" })).toBeVisible();
    expect(within(actions).getByRole("button", { name: "Receta" })).toBeVisible();
    // Opening the menu does not open the product editor behind it.
    expect(screen.queryByRole("dialog", { name: "Editar producto" })).not.toBeInTheDocument();
    fireEvent.click(edit);
    expect(await screen.findByRole("dialog", { name: "Editar producto" })).toBeVisible();
  });
});
