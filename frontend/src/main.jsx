import React from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import ConfirmationDialog from "./ConfirmationDialog";
import "./styles.css";


createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
    <ConfirmationDialog />
  </React.StrictMode>,
);
