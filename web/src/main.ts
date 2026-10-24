/**
 * Refuje console entry (master plan §6.6 T-7.3): mounts the m3-svelte app.
 * The vanilla DOM wiring this file used to hold moved to App.svelte; the
 * business-logic modules (./deploy.ts, ./railgun.ts) are unchanged.
 */
import { mount } from "svelte";
import App from "./App.svelte";
import "./style.css";

const root = document.getElementById("app");
if (!root) throw new Error("Missing #app mount point");

export default mount(App, { target: root });
