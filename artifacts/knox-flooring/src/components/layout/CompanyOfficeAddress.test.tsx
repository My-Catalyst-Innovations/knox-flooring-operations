import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { CompanyOfficeAddress } from "./CompanyOfficeAddress";

afterEach(cleanup);

it("keeps multiline and long office addresses readable and renders supplied HTML only as text", () => {
  const address = '100 Long Office Lane\nSuite <img src=x onerror="alert(1)">\n' + 'LongAddress'.repeat(30);
  const { container } = render(<CompanyOfficeAddress address={address} />);
  const office = screen.getByLabelText("Company office address");
  expect(office.textContent).toBe(address);
  expect(office).toHaveStyle({ whiteSpace: "pre-line", overflowWrap: "anywhere", fontStyle: "normal" });
  expect(container.querySelector("img,script")).toBeNull();
});

it.each([undefined, null, "", " \n\t "])("omits an empty office address (%j)", address => {
  const { container } = render(<CompanyOfficeAddress address={address} />);
  expect(container).toBeEmptyDOMElement();
});
