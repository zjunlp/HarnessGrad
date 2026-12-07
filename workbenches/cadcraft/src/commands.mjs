const readonly = new Set([
  "area",
  "constraints.dof",
  "constraints.inspect",
  "count",
  "dist",
  "drawing.inspect",
  "entities",
  "getvar",
  "groups.list",
  "id",
  "layout.list",
  "list",
  "loops",
  "massprop",
  "properties",
  "properties.describe",
  "qselect.info",
  "shapes",
  "texts",
  "usage",
]);

// Dialogs, drawing/file lifecycle, and command interpreters stay with the editor.
const editorMenus = new Set(["File", "Help", "Window"]);
const editorCommands =
  /^(?:-?(?:xref|blocklibrary|wblock|plottermanager)|document|reinit|lisp|script|appload|aliasedit|undo|u|mredo|redo|xopen|xattach|attach|imageattach|share|datalink|dataextraction|eattext|compareexport|tableexport|blocklibimport|cutclip|cutbase|copyclip|copybase|pasteclip|pasteorig|pasteblock)(?:[.-]|$)/;

export function commandMode(command) {
  if (
    command.ui ||
    !command.params?.trim() ||
    editorMenus.has(command.menu?.[0]) ||
    editorCommands.test(command.id)
  )
    return "editor";
  return readonly.has(command.id) ? "read" : "confirm";
}

function describe(command) {
  return {
    id: command.id,
    label: command.label,
    menu: command.menu,
    aliases: command.aliases,
    access: commandMode(command),
    enabled: command.enabled,
    disabledReason: command.disabledReason,
    params: command.params,
  };
}

export function searchCommands(catalog, { query = "", access, offset = 0, limit = 12 }) {
  if (
    typeof query !== "string" ||
    query.length > 120 ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20 ||
    (access !== undefined && !["read", "confirm", "editor"].includes(access))
  )
    throw new Error("命令搜索条件无效。");
  const term = query.trim().toLowerCase();
  const matches = catalog.filter((command) => {
    if (access && access !== commandMode(command)) return false;
    return [command.id, command.label, ...(command.aliases ?? []), ...(command.menu ?? [])].some(
      (value) => value.toLowerCase().includes(term),
    );
  });
  if (term) {
    const rank = (command) => {
      if (command.id === term) return 0;
      if (command.label.toLowerCase() === term || command.aliases?.includes(term)) return 1;
      if (command.id.startsWith(term) || command.label.toLowerCase().startsWith(term)) return 2;
      return 3;
    };
    matches.sort((a, b) => rank(a) - rank(b));
  }
  return {
    total: catalog.length,
    count: matches.length,
    nextOffset: offset + limit < matches.length ? offset + limit : null,
    commands: matches.slice(offset, offset + limit).map(describe),
  };
}

export function resolveCommand(catalog, name, access) {
  const id = typeof name === "string" ? name.toLowerCase() : "";
  const command =
    catalog.find((entry) => entry.id === id) ??
    catalog.find((entry) => entry.aliases?.includes(id));
  if (!command) throw new Error("当前 CADCraft 版本没有这条命令。请搜索原生命令目录。");
  const mode = commandMode(command);
  if (mode === "editor") throw new Error(`请在 CADCraft 界面运行 ${command.label}。`);
  if (mode !== access)
    throw new Error(
      `${command.id} 需要通过 ${mode === "read" ? "只读查询" : "修改审批"} 工具调用。`,
    );
  if (!command.enabled) throw new Error(command.disabledReason || "当前图纸无法运行这条命令。");
  return command;
}

export function commandArgs(args) {
  if (args === undefined) return {};
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    JSON.stringify(args).length > 8000
  )
    throw new Error("命令参数应为 CADCraft 文档中的 JSON 对象，且不能超过 8,000 字符。");
  return args;
}

export function boundedResult(result) {
  if (result === undefined || JSON.stringify(result).length <= 18_000) return result;
  const details = Object.fromEntries(
    Object.entries(result)
      .filter(
        ([, value]) =>
          ["number", "boolean"].includes(typeof value) ||
          (typeof value === "string" && value.length <= 240),
      )
      .slice(0, 16),
  );
  return { ...details, truncated: true, note: "结果较长，请用分页查询获取细节。" };
}
