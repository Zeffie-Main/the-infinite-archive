declare module "*/deck-kit/lib/role-classify.mjs" {
  export function classifyCardRoles(card: { type_line: string; oracle_text: string }): { roles: string[] };
}
