// Reserve a blank tab during the click. Only its original document may receive
// the launch response. Never put the link in the Console DOM or history.
export function reserveWorkbenchTab(label: string) {
  const tab = window.open('about:blank', '_blank');
  if (!tab) return;
  tab.opener = null;
  const page = tab.document;
  page.title = label;
  page.body.textContent = label;
  page.body.style.cssText = 'font: 1rem system-ui; padding: 2rem; color-scheme: light dark';

  const waiting = () => {
    try { return !tab.closed && tab.document === page; }
    catch { return false; } // The user navigated the tab elsewhere.
  };

  return {
    close() { if (waiting()) tab.close(); },
    navigate(url: unknown) {
      if (typeof url !== 'string') return false;
      const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/[A-Za-z0-9_-]{43}\/$/.exec(url);
      if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535 || !waiting()) return false;
      const link = page.createElement('a');
      link.rel = 'noopener noreferrer';
      link.href = url;
      link.click();
      return true;
    },
  };
}
