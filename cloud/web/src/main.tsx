import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "framer-motion";
import { App } from "./app/App";
import "glisse/styles.css";
import "./styles/global.css";
import "./styles/liquid.css";
import "./styles/glass-nav.css";
import "./styles/glass-sheets.css";
import "./styles/glass-profile.css";
import "./styles/admin.css";
import "./styles/steam.css";
import "./styles/library.css";
import "./styles/vk.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <App />
    </MotionConfig>
  </StrictMode>,
);
