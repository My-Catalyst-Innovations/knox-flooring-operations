import { expect, it } from "vitest";
import { proposalDepositError } from "@workspace/domain";
it.each([
  ["amount",-1,2500,"zero or greater"],
  ["amount",2501,2500,"exceed"],
  ["percent",101,2500,"0 and 100"],
  ["percent",NaN,2500,"zero or greater"],
  ["amount",500,2500,null], ["percent",20,2500,null], ["percent",100,2500,null], ["none",0,2500,null],
])("validates %s deposit %s against %s", (depositType,depositValue,estimatedPrice,error) => {
  const result=proposalDepositError({depositType:String(depositType),depositValue:Number(depositValue),estimatedPrice:Number(estimatedPrice)});
  if(error)expect(result).toContain(error);else expect(result).toBeNull();
});
