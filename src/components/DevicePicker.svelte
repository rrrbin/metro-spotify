<script>
  import { onMount, onDestroy } from "svelte";
  import Icon from "@iconify/svelte";
  import { musicStore } from "../store/music.js";
  import { addToast } from "../store/toast.js";
  import { accentColorStore } from "../utils/theme.js";

  export let onClose = () => {};

  let devices = [];
  let isLoading = true;
  let loadFailed = false;
  let switchingId = null;

  $: accentColor = $accentColorStore;

  const typeLabels = {
    Computer: "computer",
    Smartphone: "phone",
    Tablet: "tablet",
    Speaker: "speaker",
    TV: "tv",
    CastVideo: "cast",
    CastAudio: "cast audio",
    AVR: "receiver",
    STB: "set-top box",
    AudioDongle: "audio dongle",
    GameConsole: "game console",
    Automobile: "car",
  };

  function typeLabel(type) {
    return typeLabels[type] || "device";
  }

  // Draw the overlay on <body>: the carousel's swipe transforms would otherwise
  // clip a fixed-position element to its own column.
  function portal(node) {
    document.body.appendChild(node);
    return {
      destroy() {
        node.remove();
      },
    };
  }

  async function load() {
    isLoading = true;
    loadFailed = false;
    try {
      devices = await musicStore.loadOutputDevices();
    } catch (error) {
      console.error("Error loading devices:", error);
      loadFailed = true;
      addToast(
        error && error.status === 429
          ? "Spotify is busy. Try again later"
          : "Could not load devices"
      );
    } finally {
      isLoading = false;
    }
  }

  async function choose(device) {
    if (device.isRestricted || switchingId) return;
    if (device.isCurrent) {
      onClose();
      return;
    }
    switchingId = device.id;
    try {
      await musicStore.selectOutputDevice(device);
      onClose();
    } catch (error) {
      console.error("Error switching device:", error);
      if (error && error.status === 403) {
        addToast("Spotify does not allow control of this device");
      } else if (error && error.status === 404) {
        addToast(
          device.isThisPlayer
            ? "This phone's player is not ready. Try again"
            : "Device not available. Is Spotify open on it?"
        );
      } else if (error && error.status === 429) {
        addToast("Spotify is busy. Try again later");
      } else {
        // Show what Spotify answered, so a failure can be diagnosed from the screen
        let detail = "";
        try {
          const body = error && error.responseText ? JSON.parse(error.responseText) : null;
          detail = body?.error?.reason || body?.error?.message || "";
        } catch (e) {
          detail = "";
        }
        const code = error && error.status ? error.status : (error && error.message) || "?";
        addToast(`Could not switch device (${code}${detail ? ": " + detail : ""})`);
      }
    } finally {
      switchingId = null;
    }
  }

  // The Android back button closes the picker instead of leaving the page
  const backHandler = () => {
    onClose();
    return true;
  };

  onMount(() => {
    window.metroOverlayBack = backHandler;
    load();
  });

  onDestroy(() => {
    if (typeof window !== "undefined" && window.metroOverlayBack === backHandler) {
      window.metroOverlayBack = null;
    }
  });
</script>

<div
  use:portal
  class="device-picker"
  role="dialog"
  aria-modal="true"
  aria-label="Play on a device"
>
  <div class="picker-body">
    <span class="text-base font-[500] uppercase px-4 mt-2">spotify</span>
    <span class="text-6xl font-[200] py-1 px-4">play on</span>

    <div class="picker-list">
      {#if isLoading}
        <p class="note">looking for devices…</p>
      {:else if loadFailed}
        <button class="item" on:click={load}>
          <span class="item-title">try again</span>
        </button>
      {:else if devices.length === 0}
        <p class="note">no devices found</p>
        <p class="note small">open Spotify on a device that uses your account</p>
      {:else}
        {#each devices as device (device.id)}
          <button
            class="item"
            disabled={device.isRestricted}
            on:click={() => choose(device)}
          >
            <span
              class="item-title"
              style={device.isCurrent ? `color: ${accentColor}` : ""}
            >
              {device.name}
            </span>
            <span class="item-sub">
              {#if switchingId === device.id}
                switching…
              {:else if device.isRestricted}
                not available
              {:else}
                {typeLabel(device.type)}
              {/if}
            </span>
          </button>
        {/each}
      {/if}
    </div>
  </div>

  <!-- Application bar with a circular cancel button, as on Windows Phone -->
  <div class="app-bar">
    <button class="app-bar-button" on:click={onClose} aria-label="cancel">
      <Icon icon="mdi:close" width="20" height="20" />
    </button>
  </div>
</div>

<style>
  .device-picker {
    position: fixed;
    inset: 0;
    z-index: 9999; /* below the status bar (99999) */
    display: flex;
    flex-direction: column;
    background: #000;
    color: #fff;
    animation: picker-in 180ms ease-out;
  }

  .picker-body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding-top: 2.5rem; /* clear the status bar */
  }

  .picker-list {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    margin-top: 2rem;
    padding: 0 1rem 1.5rem;
    overflow-y: auto;
  }

  .note {
    font-size: 1.25rem;
    font-weight: 200;
    color: #9ca3af;
  }

  .note.small {
    font-size: 1rem;
  }

  .item {
    display: flex;
    flex-direction: column;
    text-align: left;
    transition: transform 0.08s;
  }

  .item:active:not(:disabled) {
    transform: translate(2px, 2px); /* same press feedback as the other controls */
  }

  .item:disabled {
    opacity: 0.4;
  }

  .item-title {
    font-size: 1.875rem;
    line-height: 2.25rem;
    font-weight: 200;
  }

  .item-sub {
    font-size: 1rem;
    font-weight: 300;
    color: #9ca3af;
  }

  .app-bar {
    display: flex;
    align-items: center;
    justify-content: center;
    box-sizing: content-box;
    height: 2.75rem;
    padding-bottom: env(safe-area-inset-bottom);
    background: #1b1b1b;
  }

  .app-bar-button {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2rem;
    height: 2rem;
    border: 2px solid #fff;
    border-radius: 9999px;
  }

  @keyframes picker-in {
    from {
      opacity: 0;
      transform: translateX(1.5rem);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
</style>
