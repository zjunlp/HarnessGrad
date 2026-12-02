/* A domain adapter passes columns [{key,label,caption?}], rows
   [{key,label,kind?,cells:{[columnKey]:{text,label?,className?,changed?}}}]
   and the selected {row,column}. onSelect updates domain state and rerenders. */
const EvidenceMatrix = (() => {
  function element(tag, text, className) {
    const item = document.createElement(tag);
    if (text !== undefined) item.textContent = text;
    if (className) item.className = className;
    return item;
  }

  function render({head, body, columns, rows, selection, onSelect}) {
    const focusWasInside = body.contains(document.activeElement);
    const hasSelection = rows.some(row => row.key === selection.row) && columns.some(col => col.key === selection.column);
    const heading = element("tr");
    for (const col of columns) {
      const th = element("th");
      th.scope = "col";
      th.append(element("span", col.label));
      if (col.caption) th.append(element("small", col.caption));
      heading.append(th);
    }
    head.replaceChildren(heading);

    function select(row, col, scroll) {
      onSelect(row.key, col.key);
      const active = body.querySelector('button[tabindex="0"]');
      active?.focus({preventScroll:true});
      if (scroll) active?.scrollIntoView({block:"nearest", inline:"nearest"});
    }

    body.replaceChildren(...rows.map((row, index) => {
      const tr = element("tr");
      tr.dataset.kind = row.kind || "";
      tr.classList.toggle("selected", row.key === selection.row);
      columns.forEach((col, colIndex) => {
        const cell = row.cells[col.key] || {text:"—", label:col.label + "，无数据"};
        const td = element("td");
        if (cell.changed) td.dataset.changed = "true";
        const item = element("button", undefined, "matrix-cell");
        item.type = "button";
        item.append(element("span", cell.text, cell.className));
        item.dataset.rowKey = row.key;
        item.dataset.col = col.key;
        const current = row.key === selection.row && col.key === selection.column;
        item.tabIndex = current || (!hasSelection && index === 0 && colIndex === 0) ? 0 : -1;
        item.classList.toggle("active-cell", current);
        item.setAttribute("aria-label", row.label + "，" + (cell.label || col.label + "，" + cell.text));
        if (current) item.setAttribute("aria-current", "true");
        item.addEventListener("click", () => select(row, col, false));
        item.addEventListener("keydown", event => {
          let nextRow = index, nextCol = colIndex;
          switch (event.key) {
            case "ArrowUp": nextRow = Math.max(0, index - 1); break;
            case "ArrowDown": nextRow = Math.min(rows.length - 1, index + 1); break;
            case "ArrowLeft": nextCol = Math.max(0, colIndex - 1); break;
            case "ArrowRight": nextCol = Math.min(columns.length - 1, colIndex + 1); break;
            case "Home": nextCol = 0; break;
            case "End": nextCol = columns.length - 1; break;
            default: return;
          }
          event.preventDefault();
          select(rows[nextRow], columns[nextCol], true);
        });
        td.append(item);
        tr.append(td);
      });
      return tr;
    }));
    if (focusWasInside) body.querySelector('button[tabindex="0"]')?.focus({preventScroll:true});
  }
  return {render};
})();
