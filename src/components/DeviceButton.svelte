<script>
  import { outputDevice } from "../store/music.js";
  import { accentColorStore } from "../utils/theme.js";
  import DevicePicker from "./DevicePicker.svelte";

  let showPicker = false;

  // White: playing on this phone. Accent colour: playing on an external device.
  $: external = !!$outputDevice;
  $: accentColor = $accentColorStore;
</script>

<button
  class="flex items-center justify-center transition-colors"
  on:click={() => (showPicker = true)}
  title={external ? `Playing on ${$outputDevice.name}` : "Play on a device"}
>
  <!-- Laptop glyph drawn here: slightly smaller than mdi:laptop, with a clear gap
       between the screen and the base so the two do not run together -->
  <svg
    width="24"
    height="24"
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    style={external ? `color: ${accentColor}` : "color: #ffffff"}
  >
    <path
      fill-rule="evenodd"
      d="M5 5h14a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm1.5 1.8v7.9h11V6.8z"
    />
    <rect x="3" y="18.2" width="18" height="1.8" rx="0.9" />
  </svg>
</button>

{#if showPicker}
  <DevicePicker onClose={() => (showPicker = false)} />
{/if}
