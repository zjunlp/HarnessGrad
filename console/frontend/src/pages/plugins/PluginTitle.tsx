import { Tooltip } from '../../components/primitives/Feedback';

export function PluginTitle({ name, label, detailsOpen, onOpen }: {
  name: string;
  label: string;
  detailsOpen: boolean;
  onOpen: () => void;
}) {
  return <Tooltip description={name} whenTruncated anchorSelector=".plugin-entry__name" disabled={detailsOpen}>
    <button type="button" className="plugin-entry__open" aria-haspopup="dialog" aria-label={label} onClick={onOpen}>
      <span className="plugin-entry__name block truncate">{name}</span>
    </button>
  </Tooltip>;
}
