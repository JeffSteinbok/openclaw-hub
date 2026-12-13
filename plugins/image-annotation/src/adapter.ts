import { createAdapter } from "carapace-plugin-sdk";
import { createEntry } from "./index.js";

export default createAdapter(createEntry(), import.meta.url);
