import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { CompanyBrand } from "./Brand";
afterEach(cleanup);
it("preserves company identity if the custom logo cannot load and retries a changed URL", () => {
  const { rerender }=render(<CompanyBrand companyName="Test Flooring" companyLogoUrl="https://example.test/broken.png" />);
  fireEvent.error(screen.getByRole("img", { name: "Test Flooring logo" }));
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(screen.getByText("Test Flooring")).toBeVisible();
  rerender(<CompanyBrand companyName="Other Company" companyLogoUrl="https://example.test/working.png" />);
  expect(screen.getByRole("img", { name: "Other Company logo" })).toHaveAttribute("src", "https://example.test/working.png");
  expect(screen.queryByText("Test Flooring")).not.toBeInTheDocument();
});
