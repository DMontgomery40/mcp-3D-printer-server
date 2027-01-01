# Open Bamboo Networking: open-source Bambu networking library

[Back to README](../README.md) · [FULU guide](./FULU.md) · [Setup reference](./SETUP.md) · [Contributors](../CONTRIBUTORS.md)

> **Thank you, [Alexey Cluster (`ClusterM`)](https://github.com/ClusterM), the [open-bamboo-networking contributors](https://github.com/ClusterM/open-bamboo-networking), and [Software Freedom Conservancy's Project Baltobu](https://f.sfconservancy.org/baltobu).** Building and maintaining an open-source drop-in replacement for Bambu Studio's closed networking plug-in in the open gives printer owners a real choice without relying on a vendor binary or cloud. If Open Bamboo Networking helps you, please consider [supporting the project](https://github.com/ClusterM/open-bamboo-networking#support-the-developer-and-the-project).

This guide applies to Bambu Lab printers (`PRINTER_TYPE=bambu`).

**[Open Bamboo Networking (OBN)](https://github.com/ClusterM/open-bamboo-networking)** is an active, AGPL-3.0 clean-room drop-in replacement for Bambu Studio's proprietary `libbambu_networking` plug-in (and the active codebase pointed to by [SFC's Project Baltobu](https://f.sfconservancy.org/baltobu/reverse-networking)). This server can load a SHA-256-verified Open Bamboo Networking plug-in through a small native helper as a first-class, LAN-only connection route (`open_bamboo_networking`) — with zero Bambu Studio, Bambu Connect, or Bambu Cloud dependency.

## License separation

`mcp-3d-printer-server` is licensed under **GPL-2.0**. Open Bamboo Networking is licensed under **AGPL-3.0**. This package does **not** vendor, embed, or redistribute Open Bamboo Networking binaries or source code. Instead, `mcp-3d-printer-server-native-setup` downloads the SHA-256-pinned upstream release directly from `ClusterM/open-bamboo-networking` into your private user configuration folder, compiles the small C++ helper from this package's own source, and loads OBN dynamically at runtime only when you choose the `open_bamboo_networking` route.

## Choose your Bambu workflow

| Workflow | What you need | Bambu software/services in the print path |
|---|---|---|
| **Direct LAN (`lan_mqtt_ftps`)** | Printer IP, serial, LAN access code; LAN Only + Developer Mode on authorization firmware | None |
| **Open Bamboo Networking — Option A (`open_bamboo_networking`)** | Separately installed OBN plug-in (`v2.4.1`, pinned by SHA-256), printer IP/serial/access code, LAN Only + Developer Mode | None (open-source plug-in, LAN-only) |
| **Open Bamboo Networking — Option B (`open_bamboo_networking` + your own credentials)** | Same OBN install plus your own `slicer_cert.pem`, `slicer_key.pem`, and `slicer_crl.pem` configured in OBN's `obn.conf` / config folder | None in the runtime (signs LAN MQTT commands locally using user-supplied credentials; neither OBN nor this server distributes private keys) |
| **FULU BambuNetwork bridge (`bambu_network`)** | FULU host runtime + 02.05.02.5x plug-in | Uses Bambu's closed plug-in (and Bambu Cloud for cloud jobs) — note OBN also ships a `v02.05.02` drop-in for FULU |

`bambu_native` (Bambu's closed native plug-in for X2D) and `bambu_connect` remain specific to [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) and are refused here. The `open_bamboo_networking` route is strictly **LAN-only** and **fail-closed**, and runs the exact same file inspection, model/nozzle/filament checks, and fresh local MQTT safety verification as every other Bambu route.

## Install Open Bamboo Networking (macOS and Linux)

Supported targets (pinned to `v2.4.1`, ABI `02.09.02`, version `02.09.02.99`):

- **macOS Apple Silicon (`darwin-arm64`)**: `obn-macos-arm64.tar.gz` (needs Apple Command Line Tools / `clang++`)
- **macOS Intel (`darwin-x64`)**: `obn-macos-x64.tar.gz` (needs Apple Command Line Tools / `clang++`)
- **Linux x86-64 (`linux-x64`)**: `obn-linux-x64.tar.gz` (needs `g++` or `clang++`)
- **Linux ARM64 (`linux-arm64`)**: `obn-linux-aarch64.tar.gz` (needs `g++` or `clang++`)

Windows native helper builds are not yet supported; use direct LAN (`lan_mqtt_ftps`) or WSL 2 on Windows.

Install the pinned Open Bamboo Networking plug-in, certificates, and helper:

```bash
npx -y -p mcp-3d-printer-server mcp-3d-printer-server-native-setup
```

(`--provider open-bamboo-networking`, `--open-bamboo-networking`, and `--obn` are also accepted; Open Bamboo Networking is the default provider in `mcp-3d-printer-server`.)

What the installer does:

1. Downloads the pinned `v2.4.1` archive for your OS and CPU from `https://github.com/ClusterM/open-bamboo-networking/releases/tag/v2.4.1` and verifies the archive's SHA-256 digest.
2. Extracts `lib/v02.09.02/libbambu_networking.{dylib,so}` and `lib/v02.09.02/libBambuSource.{dylib,so}` in pure Node (rejecting symlinks, hardlinks, and path traversal) and verifies every extracted library's SHA-256 digest.
3. Writes Bambu's public `printer.cer` and `slicer_base64.cer` (pinned by SHA-256) into `certs/`.
4. Builds the small helper binary (`bambu-native-print`) into `~/.config/mcp-3d-printer-server/open-bamboo-networking/bin/`.
5. Runs `bambu-native-print --check-plugin` offline to confirm the dynamic loader opens the plug-in and resolves every symbol before saving the install receipt (`install.json`).

### Verify or check for updates

```bash
# Re-verify every SHA-256 checksum and reload the plug-in offline
npx -y -p mcp-3d-printer-server mcp-3d-printer-server-native-setup --verify

# Check whether ClusterM/open-bamboo-networking has published a newer release
npx -y -p mcp-3d-printer-server mcp-3d-printer-server-native-setup --check-update
```

## Select the route

Pick whichever way fits your workflow:

1. **Counterpart app (iPhone, iPad, Mac, Android, Linux):** open **Settings › Printers › [Your Printer] › Connection** and choose **Open Bamboo Networking**. If it is not installed yet, Counterpart shows the setup command right under the picker.
2. **MCP tool (`counterpart_print_route`):** ask your agent to switch the route:

   ```json
   { "route": "open_bamboo_networking" }
   ```

   This updates the running server immediately and persists `BAMBU_DEFAULT_CONNECTION_MODE=open_bamboo_networking` in the working directory's `.env` file when one exists.
3. **Server environment:** set `BAMBU_DEFAULT_CONNECTION_MODE=open_bamboo_networking` in your MCP client config or `.env`.
4. **Per-call override:** pass `connection_mode: "open_bamboo_networking"` to `print_3mf`, `pause_print`, `resume_print`, or `cancel_print`.

To inspect installation status without contacting a printer, call `open_bamboo_networking_status`:

```json
{ "check_plugin": true }
```

The tool reports `available`, the pinned and installed release/ABI version, whether user-supplied signing credentials were detected (`slicerCredentialsConfigured`, boolean only — credential contents are never read or returned), the helper and plug-in paths, and the live `--check-plugin` result.

## Developer Mode vs. user-supplied signing credentials

- **Option A — LAN Only + Developer Mode (out of the box):** Enable LAN Only Mode and Developer Mode on the printer. Open Bamboo Networking uploads jobs over FTPS/BRTC and sends LAN MQTT commands cleanly without needing Bambu's closed plug-in or Bambu Cloud.
- **Option B — Non-Developer Mode with your own credentials:** On firmware with authorization control (where unsigned LAN MQTT commands are refused unless Developer Mode is enabled), Open Bamboo Networking can sign LAN MQTT commands locally if you place your own `slicer_cert.pem`, `slicer_key.pem`, and `slicer_crl.pem` in OBN's config directory (default `~/.config/mcp-3d-printer-server/open-bamboo-networking/config/`) or point `obn.conf` inside that folder at them. See the [upstream Open Bamboo Networking README](https://github.com/ClusterM/open-bamboo-networking#readme) for `obn.conf` keys (`slicer_cert_pem`, `slicer_key_pem`, `slicer_crl_pem`). Neither Open Bamboo Networking nor `mcp-3d-printer-server` distributes private signing keys.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `BAMBU_DEFAULT_CONNECTION_MODE` | `lan_mqtt_ftps` | Set to `open_bamboo_networking` to use Open Bamboo Networking by default for Bambu `print_3mf`, `pause_print`, `resume_print`, and `cancel_print`. |
| `BAMBU_OBN_HOME` | `~/.config/mcp-3d-printer-server/open-bamboo-networking` (honors `XDG_CONFIG_HOME`) | Install directory for OBN plug-in libraries, helper binary, certificates, config, and `install.json`. |
| `BAMBU_OBN_PLUGIN` | `<BAMBU_OBN_HOME>/plugin/libbambu_networking.{dylib,so}` | Override path to an Open Bamboo Networking library. Still requires pinned SHA-256 unless `BAMBU_NATIVE_ALLOW_UNPINNED_PLUGIN=1`. |
| `BAMBU_OBN_CONFIG_DIR` | `<BAMBU_OBN_HOME>/config` | Persistent config directory passed to the OBN plug-in (holds optional `obn.conf` and user-supplied `slicer_*.pem` files). |
| `BAMBU_OBN_CERT_DIR` | `<BAMBU_OBN_HOME>/certs` | Certificate directory holding Bambu's public `printer.cer` and `slicer_base64.cer`. |
| `BAMBU_NATIVE_HELPER` | `<BAMBU_OBN_HOME>/bin/bambu-native-print` | Optional trusted override for the native helper executable. |
| `BAMBU_NATIVE_ALLOW_UNPINNED_PLUGIN` | unset | Trusted override (`1`) to test a self-built or newer Open Bamboo Networking binary whose SHA-256 differs from the pinned `v2.4.1` build. |
| `BAMBU_NATIVE_TRY_EMMC_PRINT` | auto (SD/USB when ready; eMMC only when the printer advertises internal-printing support) | Set `1` or `0` to force internal storage vs. external SD/USB. Non-X2D printers without fresh `internalPrintingSupported` refuse eMMC requests. |

## Verification status

- **Real binary loading verified on macOS:** The shared `bambu-native-print` helper was tested offline (`--check-plugin`) against the real `ClusterM/open-bamboo-networking` `v2.4.1` `obn-macos-arm64` and `obn-macos-x64` libraries (`plugin_version=02.09.02.99`, `plugin=ok`). Automated tests cover archive SHA-256 pinning, strict tar extraction, install/verify flows, route switching, and progress advisories.
- **Hardware printing reports welcome:** Live physical printing through the `open_bamboo_networking` route has not yet been bench-verified by the maintainer. If you test it on your printer, please share your OS/CPU, printer model, firmware version, Option A vs. Option B setup, and outcome in an [issue](https://github.com/DMontgomery40/mcp-3D-printer-server/issues).
