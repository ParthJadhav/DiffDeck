import React from "react";
import ReactDOM from "react-dom/client";
import { preloadHighlighter } from "@pierre/diffs";
import { App } from "./App.js";
import { themeOptions } from "./lib/constants.js";
import "./styles.css";

void preloadHighlighter({
  // App loads the languages once it knows which ones the diff uses.
  langs: [],
  themes: Object.values(themeOptions),
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
