# Image Annotation

Mark up a saved image locally with Sharp and return a new JPEG for attachment to a reply.

## Tools

| Tool | Description |
|------|-------------|
| [`annotate_image`](#tool-annotate_image) | Draw boxes, circles, arrows and labels on a saved JPEG or PNG. |

## Configuration Schema

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `agentId` | string | Optional | Only this agent can use the tool. Defaults to `main`. |
| `captureDir` | string | Optional | Additional absolute input directory. Omit to allow only OpenClaw media. |

The capture directory and its immediate parent must be real directories owned by the gateway user with no group or other permissions (typically mode `0700`). Capture files must belong to the same user.

## Example config

```json
{
  "plugins": {
    "entries": {
      "image-annotation": {
        "enabled": true,
        "config": {
          "agentId": "editor",
          "captureDir": "/var/lib/example/captures"
        }
      }
    }
  }
}
```

Add `annotate_image` to the selected agent’s `tools.alsoAllow` list. The optional tool requires an agent context and is unavailable through the standalone CLI.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `OPENCLAW_STATE_DIR` | No | State directory. Defaults to `~/.openclaw`. The plugin uses its `media` subdirectory. |

## Tool Parameters

<a id="tool-annotate_image"></a>

### `annotate_image`

- `source` — absolute path to a regular JPEG or PNG file under the state directory's `media` folder, or under `captureDir` if configured. Use regular files without hard links or symlinks. Media and nested directories must belong to the gateway user and disallow writes by other users. Maximum 16 MiB and 16 megapixels.
- `shapes` — 1–20 shapes, applied in array order. Each coordinate is an integer from 0 to 1000, across the displayed width or height. The top left is `(0, 0)`.

| Shape `type` | Required fields | Meaning |
|--------------|-----------------|---------|
| `box` | `x`, `y`, `x2`, `y2` | Top-left and bottom-right corners |
| `arrow` | `x`, `y`, `x2`, `y2` | Tail and tip at distinct points |
| `circle` | `x`, `y`, `radius` | Center and radius, with radius an integer from 1 to 1000 relative to the shorter image side |
| `label` | `x`, `y`, `text` | Text position and a single line of up to 80 characters. Text extends toward the middle from the anchor. |

A successful call returns `ok`, the absolute `path` to a new JPEG in `media/outbound`, and its `width` and `height`. The original image is preserved.
