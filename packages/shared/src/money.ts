import { z } from "zod";
import { knowledgeSchema } from "./values.js";

export const decimalStringSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d{0,17})(\.\d{1,8})?$/,
    "Expected an unsigned decimal string with at most 18 integer and 8 fractional digits",
  );

export const currencyCodeSchema = z
  .string()
  .regex(/^[A-Z]{3}$/, "Expected a three-letter uppercase currency code");

export const moneySchema = z
  .object({
    amount: decimalStringSchema,
    currency: currencyCodeSchema,
  })
  .strict();

export const finishSchema = z.enum(["nonfoil", "foil", "etched"]);
export const priceBasisSchema = z.enum([
  "daily-estimate",
  "market-observation",
  "retail-ask",
  "buylist",
  "in-stock-offer",
  "purchase-history",
]);

export const priceObservationSchema = z
  .object({
    schemaVersion: z.literal(1),
    printingId: z.string().uuid(),
    finish: finishSchema,
    currency: currencyCodeSchema,
    price: knowledgeSchema(moneySchema),
    provider: z.string().trim().min(1).max(100),
    basis: priceBasisSchema,
    observedAt: z.iso.datetime({ offset: true }),
  })
  .strict()
  .superRefine((observation, context) => {
    if (
      observation.price.state === "known" &&
      observation.price.value.currency !== observation.currency
    ) {
      context.addIssue({
        code: "custom",
        path: ["price", "value", "currency"],
        message: "Known price currency must match the observation currency",
      });
    }
  });

export type Money = z.infer<typeof moneySchema>;
export type Finish = z.infer<typeof finishSchema>;
export type PriceBasis = z.infer<typeof priceBasisSchema>;
export type PriceObservation = z.infer<typeof priceObservationSchema>;
