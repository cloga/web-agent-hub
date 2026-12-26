# Out-of-Band Host Onboarding & Recovery: IP-KVM, VM Native Channels, and Intel vPro/AMT

- **Tracks**: `#839` (`cloga/web-agent-hub#839`)
- **Date**: 2026-12-26
- **Status**: Research Record (with real-hardware verification on `home-dell-7400`)

---

## 1. Background & Architectural Positioning

When onboarding new worker hosts or recovering an unresponsive host (kernel panic, GRUB hang, broken network, or OS crash), software-only channels (`copilot-worker`, SSH, RDP, VNC) lose connectivity. Out-of-band (OOB) management gives an AI Agent (or Chief) hardware/hypervisor-level visibility and control independent of the guest OS.

### 1.1 Recommended Two-Plane Architecture

Out-of-band channels should **complement**, not replace, `copilot-worker`:

- **Physical hosts**: `Hardware IP-KVM / Intel AMT` (OS installation + zero-touch initial onboarding to launch `copilot-worker` + crash/offline recovery) → hand off to native `copilot-worker` for daily work.
- **Virtual machines (VMs)**: `cloud-init / unattend.xml` + `Guest Agent` (fast automated onboarding) + hypervisor built-in `VNC/SPICE/Serial Console` (recovery) → hand off to native `copilot-worker`.

### 1.2 Why Not Replace `copilot-worker` with KVM for Daily Execution

| Dimension | Native `copilot-worker` / CLI | Hardware IP-KVM / Visual Control |
| --- | --- | --- |
| **Target OS software** | Requires booted OS + worker runtime | **Zero software / zero intrusion** (looks like display + USB HID) |
| **BIOS / POST / GRUB / BitLocker** | Unavailable | **Full access** from power-on |
| **Crash / BSOD / network outage** | Offline | **Still visible**, supports hard reset / ATX power cycle |
| **Execution speed & token cost** | Direct CLI/SDK execution, fast & low cost | Screenshot → vision model → simulated HID (**10–50× slower**, high multimodal token cost) |
| **Reliability & observability** | Exact exit codes, streaming logs, parallel sub-agents | Fragile to popups, IME state, resolution shifts; no structured exit codes |

---

## 2. Open-Source IP-KVM MCP Solutions Survey

Several open-source MCP servers already expose IP-KVM / BMC / AMT hardware directly to Copilot CLI and similar agents:

1. **`kvm-pilot`** (`https://github.com/DustinTrap/kvm-pilot`)
   - **Supported hardware**: PiKVM, GL.iNet Comet (`GL-RM1` / `GL-RM1PE`), BliKVM, JetKVM, server BMC (Redfish / IPMI), **Intel AMT / vPro**, and post-boot SSH.
   - **Key strength**: Built-in tiered safety guardrails (`READ_ONLY=1` screen observation → `DRY_RUN=1` simulation → progressive unlock of HID/power capabilities). Suitable for driving POST, BIOS, GRUB, and OS installation.
2. **`nanokvm-mcp`** (`https://github.com/scgreenhalgh/nanokvm-mcp`)
   - **Supported hardware**: Sipeed NanoKVM (~200–350 CNY hardware cost; REST + WebSocket + MJPEG capture + USB HID + power control).
   - **Key strength**: FastMCP-based, lowest hardware barrier to entry; configure `NANOKVM_HOST` and credentials to attach as an MCP server.
3. **`pikvm_mcp_server`** (`https://github.com/KultivatorConsulting/pikvm_mcp_server`)
   - **Supported hardware**: PiKVM V3 / V4.
   - **Key strength**: Built-in vision-based cursor auto-calibration to compute coordinate scaling offsets and avoid click drift.

### Selection Summary

- **Lowest-cost external hardware trial**: Sipeed NanoKVM (or GL.iNet GL-RM1) + `nanokvm-mcp` / `kvm-pilot`.
- **Zero extra hardware on vPro-capable business laptops (e.g., Dell Latitude 7400)**: Enable motherboard-native **Intel AMT** and connect via `kvm-pilot` / MeshCommander.

---

## 3. Virtual Machine Onboarding & Recovery (No Hardware KVM Needed)

VMs already have hypervisor-native OOB primitives that are faster and more reliable than visual KVM clicking:

| Scenario | Recommended Mechanism | Outcome |
| --- | --- | --- |
| **New VM zero-touch onboarding** | **`cloud-init`** (Linux) / **`unattend.xml`** (Windows) | Inject Web Agent Hub Pairing Token + `copilot-worker` bootstrap script via `user-data`; host comes online in ~30s with zero manual steps or visual clicking. |
| **Existing VM recovery (no SSH / broken network)** | **QEMU Guest Agent (`qga`)** (Proxmox/KVM), **Hyper-V PowerShell Direct**, or cloud **Run Command** | Execute host-to-guest recovery commands and restart `copilot-worker` without guest networking. |
| **BIOS / boot screen / GUI debugging** | **Proxmox / libvirt built-in VNC / SPICE + Serial Console** | Free software IP-KVM; can also be bridged to an agent MCP when visual boot debugging is needed. |

---

## 4. Intel vPro / AMT Architecture & `home-dell-7400` Hardware Verification

### 4.1 How Intel vPro / AMT Works

Intel Active Management Technology (AMT) runs on the motherboard's **Intel Management Engine (ME)** firmware subsystem independently of the host OS. While the machine has AC power and network connectivity, AMT can operate during OS freeze, kernel panic, BIOS/GRUB, or supported low-power states to provide:

1. Firmware-level remote KVM (screen view + keyboard/mouse, including BIOS UI)
2. Remote power on / hard power cycle / reset
3. Remote ISO mounting (IDE-R / Storage Redirection) for OS reinstall

### 4.2 Real-Hardware Verification on `home-dell-7400` (Verified 2026-12-26)

Direct inspection on `home-dell-7400` (`dell-7400`, Ubuntu) confirms **full Intel vPro / AMT hardware and firmware support**:

- **System / BIOS**: `Dell Inc. Latitude 7400`, BIOS `1.23.0` (`09/12/2022`)
- **CPU**: `Intel(R) Core(TM) i7-8665U CPU @ 1.90GHz` (vPro-capable SKU)
- **Intel MEI Controller**: `00:16.0 Communication controller [0780]: Intel Corporation Cannon Point-LP MEI Controller #1 [8086:9de0] (rev 30)`
  - `/dev/mei0` state: `ENABLED`
  - Firmware version (`/sys/class/mei/mei0/fw_ver`): `12.0.92.2145` (Corporate / full AMT firmware)
  - HBM version: `2.2`
- **AMT-exclusive PCI Device**: `00:16.3 Serial controller [0700]: Intel Corporation Cannon Point-LP Keyboard and Text (KT) Redirection [8086:9de3] (rev 30)` (Intel AMT SOL/KT hardware; absent on consumer non-AMT ME platforms)
- **Enumerated AMT MEI Clients (`/sys/bus/mei/devices/`)**:
  - `12f80028-b4b7-4b2d-aca8-46e0ff65814c` — PTHI (Intel AMT Platform Manageability)
  - `6733a4db-0476-4e7b-b3af-bcfc29bee7a7` — AMTHI / LME (Local Management Engine / LMS)
  - `05b79a6f-4628-4d7f-899d-a91514cb32ab` — Intel AMT Watchdog
- **Network Hardware**:
  - `00:14.3 Network controller [0280]: Intel Corporation Cannon Point-LP CNVi [Wireless-AC] [8086:9df0] (rev 30)` (Intel Wireless-AC 9560, vPro-certified Wi-Fi)
  - **No onboard RJ45 Ethernet NIC** (`ip -br link` only shows `lo` and `wlo1`).
- **Current AMT Provisioning State**: No local AMT/LMS ports (`16992`/`16993`/`5900`) listening yet; MEBx has not been provisioned yet.

### 4.3 Network Constraints & Security Guardrails for Latitude 7400

1. **Wireless AMT required (no USB NIC support)**:
   - Intel AMT only binds to onboard Intel vPro NICs and **cannot** use USB / Type-C dock Ethernet adapters.
   - Because Latitude 7400 lacks an onboard RJ45 NIC, AMT must be configured over the onboard **Intel Wireless-AC 9560** (`Wireless Manageability`).
   - AMT wireless profiles typically require **WPA2-PSK** (pure WPA3 is unsupported) and can be synced via `rpc-go` or MeshCommander.
2. **Power-state expectations on Wi-Fi**:
   - Configure MEBx power policy to `ON in S0, ME Wake in S3, S4-5`.
   - Over Wi-Fi, **S0** (running / OS hung / BIOS screen) and AC-powered **S3** (sleep) are the primary reliable states; **S5** (full shutdown) wireless persistence depends on router behavior and firmware power policy (to be validated during actual MEBx setup).
3. **Security boundary**:
   - Set a strong MEBx password during initial provisioning (`Ctrl + P` or `F12` boot menu → MEBx).
   - **Never expose AMT ports (`16992`, `16993`, `16994`, `16995`, `5900`) to the public internet.** Restrict access strictly to the home LAN or Tailscale mesh.

---

## 5. Follow-Up Candidates (Unverified / Next Steps)

1. Provision MEBx Wireless AMT on `home-dell-7400` and validate end-to-end screen capture, BIOS access, and power-cycle recovery via `kvm-pilot` (starting with `READ_ONLY=1`).
2. Add a reusable `cloud-init` template for zero-touch Linux VM onboarding into Web Agent Hub.
