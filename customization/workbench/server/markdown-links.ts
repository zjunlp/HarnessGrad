import { fromMarkdown } from "mdast-util-from-markdown";

export function markdownLinks(text: string) {
  const destinations = new Set<string>();
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  function visit(
    node: ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>["children"][number],
  ) {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if (node.type === "link" || node.type === "image") destinations.add(node.url);
    if (node.type === "linkReference" || node.type === "imageReference")
      references.add(node.identifier);
    if ("children" in node) for (const child of node.children) visit(child);
  }
  visit(fromMarkdown(text));
  for (const ref of references) if (definitions.has(ref)) destinations.add(definitions.get(ref)!);
  return destinations;
}
