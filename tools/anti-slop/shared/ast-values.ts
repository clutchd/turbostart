import type { ESTree } from "@oxlint/plugins";
import { Schema } from "effect";

export type VisitorKeys = Readonly<Record<string, readonly string[]>>;

export const isString = Schema.is(Schema.String);

export const isStringLiteral = (
  node: ESTree.Node | null | undefined,
): node is ESTree.StringLiteral => node?.type === "Literal" && isString(node.value);

const isNodeFields = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isNodeList = Schema.is(Schema.Array(Schema.Unknown));
const isTaggedNode = Schema.is(Schema.Struct({ type: Schema.String }));

/** List the child nodes that Oxlint's visitor keys name on a node. */
export function childNodes(node: ESTree.Node, visitorKeys: VisitorKeys): readonly ESTree.Node[] {
  if (!isNodeFields(node)) return [];
  return (visitorKeys[node.type] ?? []).flatMap((key) => {
    const value = node[key];
    const values = isNodeList(value) ? value : [value];
    // SAFETY: visitor keys name only ESTree child-node properties, and each child carries a node type tag.
    return values.flatMap((child) => (isTaggedNode(child) ? [child as ESTree.Node] : []));
  });
}
