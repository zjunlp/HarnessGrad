import { MapPin, Search, X } from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { Station } from "./data-types";
import { searchStations } from "./model";

export default function StationSearch({
  stations,
  selected,
  onSelect,
  onClear,
}: {
  stations: Station[];
  selected: Station | undefined;
  onSelect: (station: Station) => void;
  onClear: () => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const id = useId();
  const matches = useMemo(() => searchStations(stations, query), [stations, query]);
  const hasList = open && Boolean(query.trim());
  const choose = (station: Station) => {
    onSelect(station);
    setQuery("");
    setOpen(false);
    setIndex(0);
  };
  return (
    <div className="coastal-search">
      <Search size={17} aria-hidden="true" />
      <input
        role="combobox"
        aria-label="搜索站点"
        aria-expanded={hasList}
        aria-controls={id}
        aria-autocomplete="list"
        aria-activedescendant={hasList && matches[index] ? `${id}-${index}` : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={selected ? `${selected.name} · ${selected.id}` : "搜索站名、州缩写或编号"}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
          setIndex(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && hasList) {
            event.preventDefault();
            setOpen(false);
          }
          if (event.key === "ArrowDown" && matches.length) {
            event.preventDefault();
            setOpen(true);
            setIndex((value) => (value + 1) % matches.length);
          }
          if (event.key === "ArrowUp" && matches.length) {
            event.preventDefault();
            setIndex((value) => (value + matches.length - 1) % matches.length);
          }
          if (event.key === "Enter" && hasList && matches[index]) {
            event.preventDefault();
            choose(matches[index]);
          }
        }}
      />
      {(query || selected) && (
        <button
          type="button"
          className="coastal-search-clear"
          aria-label={query ? "清除搜索" : "取消站点选择"}
          onClick={() => {
            if (query) setQuery("");
            else onClear();
            setIndex(0);
            setOpen(false);
          }}
        >
          <X size={16} />
        </button>
      )}
      <div className="coastal-search-menu" hidden={!hasList}>
        {!matches.length && (
          <p role="status">{stations.length ? "没有匹配的站点" : "站点目录尚未加载"}</p>
        )}
        <ul id={id} role="listbox" aria-label="搜索结果">
          {matches.map((station, i) => (
            <li
              id={`${id}-${i}`}
              key={station.id}
              role="option"
              aria-selected={i === index}
              onPointerMove={() => setIndex(i)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(station)}
            >
              <MapPin size={16} aria-hidden="true" />
              <span>{station.name}</span>
              <small>{[station.region, station.id].filter(Boolean).join("  ·  ")}</small>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
