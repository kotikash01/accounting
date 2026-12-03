/** Pure post-login routing decision — see spec "Post-login routing". */
export type Landing =
  | { kind: "firm"; slug: string }
  | { kind: "client"; firms: string[] }
  | { kind: "switch" }
  | { kind: "none" };

export interface RoutingInput {
  firmSlugs: string[];
  clientSlugs: string[];
}

export function resolveLanding(input: RoutingInput): Landing {
  const hasFirm = input.firmSlugs.length > 0;
  const hasClient = input.clientSlugs.length > 0;
  if (hasFirm && hasClient) return { kind: "switch" };
  if (hasFirm) return { kind: "firm", slug: input.firmSlugs[0] };
  if (hasClient) return { kind: "client", firms: input.clientSlugs };
  return { kind: "none" };
}
