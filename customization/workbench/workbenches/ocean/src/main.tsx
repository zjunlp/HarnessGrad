import { createRoot } from "react-dom/client";
import CoastalWorkbench from "./CoastalWorkbench";
import { insertDraft, isConnected, useHostContext } from "./host";

document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches
  ? "dark"
  : "light";

function App() {
  const context = useHostContext();
  if (!isConnected())
    return (
      <p className="coastal-wait" role="status">
        正在连接工作台…
      </p>
    );
  return (
    <CoastalWorkbench
      item={context.results.at(0)}
      disabled={!context.draftAvailable}
      insertDraft={insertDraft}
    />
  );
}

createRoot(document.getElementById("ocean-root")!).render(<App />);
