import { homedir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { formatResult, type HostToolContext, type PluginEntry, type PluginTool } from "carapace-plugin-sdk";
import { annotate, AnnotationError, parameters } from "./handlers.js";

const name = "annotate_image";

// Register a context factory so other agents never see the tool.
export function createEntry(): PluginEntry {
  return {
    id: "image-annotation",
    name: "Image Annotation",
    description: "Draw boxes, circles, arrows and labels on local images.",
    contracts: { tools: [name] },
    toolMetadata: { [name]: { optional: true } },
    configSchema: Type.Object({
      agentId: Type.Optional(Type.String({
        minLength: 1, default: "main", description: "Only this agent can use annotate_image.",
      })),
      captureDir: Type.Optional(Type.String({
        pattern: "^/", description: "Optional absolute path to a private capture directory.",
      })),
    }, { additionalProperties: false }),
    register(api) {
      const { agentId = "main", captureDir } = api.pluginConfig ?? {};
      const media = join(process.env.OPENCLAW_STATE_DIR?.trim() || join(homedir(), ".openclaw"), "media");
      const tool: PluginTool = {
        name,
        label: "Annotate image",
        description:
          "Draw boxes, circles, arrows or labels on a saved JPEG or PNG. Inspect the image first. " +
          "Use integer coordinates 0–1000 from the top left. Boxes and arrows end at x2,y2. " +
          "Circle radius is relative to the shorter side. Labels require text. Returns a new JPEG path.",
        parameters,
        async execute(_id, params) {
          try {
            return formatResult(await annotate(params, media, typeof captureDir === "string" ? captureDir : undefined));
          } catch (error) {
            const message = error instanceof AnnotationError ? error.message :
              "Could not annotate the image. Check that the source is readable, at most 16 megapixels, and outbound media is writable.";
            return { ...formatResult({ ok: false, error: message }, message), isError: true };
          }
        },
      };
      api.registerTool((ctx?: HostToolContext) => agentId && ctx?.agentId === agentId ? tool : null,
        { name, optional: true });
    },
  };
}
