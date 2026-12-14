// Tabs are data-driven so future sections only need to register a screen component.

import { useState } from "react";
import GeneralPage from "./GeneralPage.jsx";

export default function App() {
  const [activeTab, setActiveTab] = useState("general");
  const tabs = [{ id: "general", label: "General", component: GeneralPage }];
  const active = tabs.find((tab) => tab.id === activeTab) ?? tabs[0];
  const ActiveScreen = active.component;

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Kogknit home" onClick={() => setActiveTab("general")}>
          <span className="brand-mark">K</span><span>Kogknit</span>
        </a>
        <nav className="top-tabs" aria-label="Workspace sections">
          {tabs.map((tab) => <button key={tab.id} className={`top-tab ${tab.id === active.id ? "active" : ""}`} type="button"
            aria-current={tab.id === active.id ? "page" : undefined} onClick={() => setActiveTab(tab.id)}>{tab.label}</button>)}
        </nav>
        <div className="topbar-status"><span className="status-dot" /> Local workspace</div>
      </header>
      <main className="workspace" id="top"><ActiveScreen /></main>
    </div>
  );
}
