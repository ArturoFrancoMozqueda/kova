import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RegisterProductCard } from "./RegisterPresentation";

describe("RegisterProductCard", () => {
  it("explains an unavailable product without adding it", () => {
    const onAdd = vi.fn();
    const onDisabledSelect = vi.fn();

    render(
      <RegisterProductCard
        ariaLabel="Americano chico — sin stock. Actualiza inventario para vender."
        disabled
        name="Americano chico"
        price="38.00"
        onAdd={onAdd}
        onDisabledSelect={onDisabledSelect}
      />,
    );

    const product = screen.getByRole("button", { name: /americano chico.*sin stock/i });
    expect(product).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(product);

    expect(onDisabledSelect).toHaveBeenCalledTimes(1);
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("marks a product without a photo with its category color, and keeps photos clean", () => {
    const { rerender } = render(<>
      <RegisterProductCard ariaLabel="Agregar Latte mediano" name="Latte mediano" price="45.00" accentSeed="bebidas" />
      <RegisterProductCard ariaLabel="Agregar Té verde" name="Té verde" price="30.00" accentSeed="bebidas" />
      <RegisterProductCard ariaLabel="Agregar Galleta" name="Galleta" price="15.00" accentSeed={null} />
    </>);
    const [latte, tea, cookie] = screen.getAllByTestId("product-monogram");
    expect(latte).toHaveTextContent("LM");
    expect(cookie).toHaveTextContent("GA");
    expect(latte).toHaveAttribute("aria-hidden", "true");
    expect(latte!.style.color).not.toBe("");
    expect(latte!.style.color).toBe(tea!.style.color);
    expect(screen.getByRole("button", { name: "Agregar Latte mediano" })).toBeInTheDocument();

    rerender(<RegisterProductCard ariaLabel="Agregar Latte" name="Latte" price="45.00" accentSeed="bebidas" image={<span>foto</span>} />);
    expect(screen.queryByTestId("product-monogram")).not.toBeInTheDocument();
  });

  it("gives a grid tile without a photo the same 80 px block a photo uses", () => {
    render(<RegisterProductCard gridTile ariaLabel="Agregar Cuerno" name="Cuerno" price="16.00" accentSeed="pan" />);
    const monogram = screen.getByTestId("product-monogram");
    expect(monogram).toHaveClass("h-20", "w-full");
    expect(monogram).toHaveTextContent("CU");
    // The monogram replaces the photo slot instead of sitting beside the name.
    expect(monogram.parentElement).toBe(screen.getByText("Cuerno").parentElement!.parentElement);
  });
});
