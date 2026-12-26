export const normalizeFilePath = (value: string) => {
  let path = value.split(/[?#]/, 1)[0];
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      path = `${url.hostname && url.hostname.toLowerCase() !== "localhost" ? `//${url.hostname}` : ""}${url.pathname}`;
    } catch {
      path = path.replace(/^file:\/\//i, "");
    }
  }
  try {
    path = decodeURIComponent(path);
  } catch {
    /* Keep literal percent signs in local filenames. */
  }
  return path
    .replaceAll("\\", "/")
    .replace(/^\/([a-z]:\/)/i, "$1")
    .replace(/:\d+(?::\d+)?$/, "");
};

export const absoluteFilePath = (value: string) =>
  value.startsWith("/") || /^[a-z]:\//i.test(value);

export function workspaceFile(href: string, workspace: string, projectOnly = false) {
  if (!href || href.startsWith("#") || href.startsWith("//") || /^(https?|mailto|tel):/i.test(href))
    return null;
  let candidate = normalizeFilePath(href);
  const normalizedRoot = workspace.replaceAll("\\", "/");
  const root = normalizedRoot === "/" ? "/" : normalizedRoot.replace(/\/$/, "");
  const absolute = candidate.startsWith("/") || /^[a-z]:\//i.test(candidate);
  if (absolute) {
    const compareCandidate = /^[a-z]:/i.test(candidate) ? candidate.toLowerCase() : candidate;
    const compareRoot = /^[a-z]:/i.test(root) ? root.toLowerCase() : root;
    if (
      !compareRoot ||
      !(compareRoot === "/"
        ? compareCandidate.startsWith("/")
        : compareCandidate.startsWith(`${compareRoot}/`))
    )
      return { unavailable: true as const, path: "" };
    candidate = candidate.slice(root === "/" ? 1 : root.length + 1);
  } else {
    candidate = candidate.replace(/^\.\//, "");
    const rootName = root.split("/").pop();
    // In a delivered /work a relative "project/" is a real subdirectory.
    // Its name can match the last component of the host workspace by chance.
    if (!projectOnly && rootName && candidate.startsWith(`${rootName}/`))
      candidate = candidate.slice(rootName.length + 1);
  }
  const parts = candidate.split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.some((part) => part === ".."))
    return { unavailable: true as const, path: "" };
  return { unavailable: false as const, path: parts.join("/") };
}
