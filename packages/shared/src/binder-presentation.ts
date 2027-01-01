import { z } from "zod";

// ManaBox's fixed Material 500 palette, recorded from the New binder box on
// 2026-10-29. Order and values are evidence; a different hue must not slip into
// the picker or the stored record by accident.
export const binderAccentColors = [
  { name: "Red", hex: "#F44336" },
  { name: "Pink", hex: "#E91E63" },
  { name: "Purple", hex: "#9C27B0" },
  { name: "Deep purple", hex: "#673AB7" },
  { name: "Indigo", hex: "#3F51B5" },
  { name: "Blue", hex: "#2196F3" },
  { name: "Light blue", hex: "#03A9F4" },
  { name: "Cyan", hex: "#00BCD4" },
  { name: "Teal", hex: "#009688" },
  { name: "Green", hex: "#4CAF50" },
  { name: "Light green", hex: "#8BC34A" },
  { name: "Lime", hex: "#CDDC39" },
  { name: "Yellow", hex: "#FFEB3B" },
  { name: "Amber", hex: "#FFC107" },
  { name: "Orange", hex: "#FF9800" },
  { name: "Deep orange", hex: "#FF5722" },
  { name: "Brown", hex: "#795548" },
  { name: "Grey", hex: "#9E9E9E" },
  { name: "Blue-grey", hex: "#607D8B" },
  { name: "Black", hex: "#121212" },
  { name: "White", hex: "#FFFFFF" },
] as const;

export type BinderAccentColor = (typeof binderAccentColors)[number]["hex"];

export const binderAccentColorSchema = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/u, "Binder color must be a six-digit hex color")
  .transform((value) => value.toUpperCase())
  .refine((value) => binderAccentColors.some((entry) => entry.hex === value), {
    message: "Binder color must be one of the supported palette colors",
  });

/**
 * The smallest durable cover reference: the guarded loopback image route the
 * picker and tiles already use. It carries only printing, face and size; image
 * bytes stay in the verified cache, never in the store.
 */
export const binderCoverImageMaxBytes = 256;
// The image route's exact face range; one constant keeps both boundaries aligned.
export const printingImageFaceIndexMinimum = -1;
export const printingImageFaceIndexMaximum = 20;
const binderCoverImagePattern =
  /^\/api\/images\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/(-?\d{1,2})\/(small|normal)$/iu;
export type BinderCoverImageReference = {
  printingId: string;
  faceIndex: number;
  size: "small" | "normal";
};
export function parseBinderCoverImage(value: string): BinderCoverImageReference | null {
  const match = binderCoverImagePattern.exec(value);
  if (!match) return null;
  const faceIndex = Number(match[2]);
  if (
    !Number.isInteger(faceIndex) ||
    faceIndex < printingImageFaceIndexMinimum ||
    faceIndex > printingImageFaceIndexMaximum
  )
    return null;
  return {
    printingId: match[1]!.toLowerCase(),
    faceIndex,
    size: match[3] as BinderCoverImageReference["size"],
  };
}
export function formatBinderCoverImage(reference: BinderCoverImageReference): string {
  return `/api/images/${reference.printingId}/${reference.faceIndex}/${reference.size}`;
}
export const binderCoverImageSchema = z
  .string()
  .max(binderCoverImageMaxBytes)
  .superRefine((value, context) => {
    if (!parseBinderCoverImage(value))
      context.addIssue({
        code: "custom",
        message: "Binder cover image must be a local card image reference",
      });
  });

/** Named refusal while a store still predates the presentation table. */
export const binderPresentationUpgradeRequiredCode = "binder-presentation-upgrade-required";

export const binderPresentationSchema = z.strictObject({
  accentColor: binderAccentColorSchema.nullable(),
  coverImage: binderCoverImageSchema.nullable(),
});
