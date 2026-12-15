# Image to 3D and 2D tests on a mixed home fleet (15 December 2026)

Results of tests run through the swarm on four home PCs with different graphics cards. Nothing here is a hub feature: it is a lab log, kept so the numbers are not lost. The cards are named by model; PC names, addresses and accounts are left out on purpose. Raw logs, models and pictures stay private.

Setup: `trellis.cpp` v0.8.1 (image to 3D, Vulkan), TRELLIS.2 weights q8, resolution 512, seed 42, the same crate picture on every card. KoboldCpp v1.126.2 (Vulkan build) for 2D. Every run is one variable at a time. All speeds are from these runs, one run each, not averages.

## 3D: stage 3 (sparse structure) per card and flag
Right result: about 4,000 to 7,000 voxels. About 1,000 voxels: flat planks instead of a crate.

| Card | Flags | Stage 3 | Voxels | Verdict |
|---|---|---|---|---|
| RTX 3070 | none (whole run) | 29 s | 4,657 | right crate; 266 s in total |
| RX 5700 XT | none (whole run) | 425 s | 4,627 | right crate; 1,347 s in total |
| RX 5700 XT | `--no-fa` | 76 s | 4,630 | right, 5.6 times faster |
| RX 5700 XT | `--no-fa --f32` | 76 s | 4,633 | right, same as `--no-fa` |
| RX 5700 XT | `--f32`, `--fa-f32`, `--sched on` | 441, 441, 438 s | about 4,600 | right, no gain |
| RX 580 | none (whole run) | 602 s | 995 | wrong, planks; 751 s in total |
| RX 580 | `--no-fa` | 206 s | 1,014 | wrong, faster |
| RX 580 | `--no-fa --f32` | 203 s | 1,014 | wrong |
| RX 580 | `--fa-f32` | 281 s | 995 | wrong |
| RX 580 | `--f32` | over 483 s | not finished | too slow |
| RX 580 | `--sched on` | 279 s | 3,962 | voxel count looks right |
| RX 580 | `--sched on --no-fa` (whole run, 679 s) | 200 s | 3,991 | **still wrong**: a long form of hanging wooden strips, not a crate |

Lessons:
- `--no-fa` (FlashAttention off) is the speed fix on the RX 5700 XT. It matches a llama.cpp discussion saying Vulkan FlashAttention is only good on NVIDIA with `coopmat2`; elsewhere the work falls to a slow path.
- On the RX 580 no flag gave the crate. The voxel count alone is not proof of a good shape: look at the model from two fixed angles.
- 3D on the processor of the RX 580 PC (a Xeon): stage 3 took about 235 s per step, so roughly 47 minutes for 12 steps; stopped at 15 minutes with no result. Not practical.
- Capabilities printed by ggml (RX 580: `fp16 0, warp size 64, shared 32768, int dot 0, no matrix cores`, the only card without fp16. Warp size 64 is not the cause: the RX 9070 XT also reports warp 64 (`fp16 1, int dot 1, KHR_coopmat`) and gives a right crate. A missing fp16 path is the remaining difference, not proven):
  Earlier list: RTX 3070 `fp16 1, shared memory 49152, int dot 1, coopmat2`; RX 5700 XT `fp16 1, shared 32768, int dot 0, no matrix cores`. Polaris has no fast FP16 and no int8 dot product (from public sources, not measured here).

## 2D: KoboldCpp, Stable Diffusion 1.5, 512x512, 20 steps, Euler, seeds 11/22/33/44
The server listens on 127.0.0.1 only. The first picture includes warm-up.

| Card | Load | Seconds per picture | Video memory |
|---|---|---|---|
| RTX 3070 | 8 s | 18 (first), then 5.3 | 3.8 GB |
| RX 5700 XT | 16 s | 10.7 (first), then 9.4 | 2.3 GB |
| Ryzen integrated graphics (aborted after one picture) | 16 s | about 138 (6.9 s per step) | n/a |
| RX 580 | 11 s | 30 (first), then 27.7 | 2.0 GB |
| RX 9070 XT | 15 s | 6 (first), then 3.1 | 4.5 GB |

The RX 580 picture is almost the same as the RTX 3070 one (same prompt and seed): Vulkan gives correct results for Stable Diffusion on Polaris, so the wrong 3D shape is specific to the `trellis.cpp` kernels, not to the card as a whole.

KoboldCpp against ComfyUI, same prompt, seeds, 512x512, 20 steps, Euler (seconds per image after warm-up, +-0.5 s for ComfyUI):

| Card | KoboldCpp (Vulkan) | ComfyUI | ComfyUI backend | Faster |
|---|---|---|---|---|
| RX 9070 XT | 3.1 | 1.5 | ROCm | ComfyUI, 2.1x |
| RTX 3070 | 5.3 | 3.0 | CUDA | ComfyUI, 1.8x |
| RX 5700 XT | 9.4 | 15.1 | DirectML | KoboldCpp, 1.6x |
| RX 580 | 27.7 | 40.9 | DirectML | KoboldCpp, 1.5x |

Where ComfyUI has a native backend (ROCm, CUDA) it wins; where it only has DirectML, KoboldCpp on Vulkan is about 1.5x faster and uses far less video memory (2.0-2.3 GB against 7+ GB, the ComfyUI figure includes memory DirectML reserves). The two programs make different noise for the same seed, so speed is compared, not pixels.

## What the hub lacked for workers (read from its docs and code)
1. Workers are not linked to the shared memory or the relay. The swarm logs only "batch sent"; results, card and timing are lost. Planned: the dispatcher writes outcomes with the worker's name.
2. A step reports no peak video or system memory.
3. `swarm.md` says to start the worker with a scheduled task "whether the user is logged on or not", but the worker refuses to start unless it runs as the same Windows user as Tailscale. A start over SSH waits for ever. The working way: a start script in that user's Startup folder, or a one-time interactive task for that same user.
4. No support for models that see pictures (no `vision` or `mmproj` in docs or source).
5. `llm-rpc.md` still says "not yet tested between two PCs".
6. Swarm page, free-text commands and standby dispatcher (alphas 1, 3, 10) are not started.

## Outside sources read (no code from them was run)
- A third-party RX 580 guide and a forum thread: Vulkan through ggml is the stable path on Polaris; SD 1.5 512x512 at 50 steps about 72 s, SDXL about 357 s (the author's numbers). Their servers bind to all addresses and open firewall ports: not copied.
- Engines judged not useful for this fleet: SGLang, LMDeploy and DeepSpeed-MII (CUDA first, no Vulkan; LMDeploy kept as an optional test on the NVIDIA card only).
