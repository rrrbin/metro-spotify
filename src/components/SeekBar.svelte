<script>
  import { musicStore } from "../store/music.js";

  // Playback position, in seconds / percent (from the playback progress store)
  export let currentTime = 0;
  export let duration = 0;
  export let seekValue = 0;

  // While the user drags, the position being previewed in seconds; otherwise null.
  // Bind it to show the preview in the time label.
  export let dragTime = null;

  let track;
  let dragging = false;
  let dragValue = 0; // percent

  $: shownValue = dragging ? dragValue : seekValue;

  function valueFromEvent(event) {
    const rect = track.getBoundingClientRect();
    if (!rect.width) return 0;
    const ratio = (event.clientX - rect.left) / rect.width;
    return Math.max(0, Math.min(1, ratio)) * 100;
  }

  function update(event) {
    dragValue = valueFromEvent(event);
    dragTime = (dragValue / 100) * duration;
  }

  function onDown(event) {
    if (!duration) return;
    dragging = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    update(event);
  }

  function onMove(event) {
    if (dragging) update(event);
  }

  function onUp(event) {
    if (!dragging) return;
    update(event);
    const target = dragTime;
    dragging = false;
    dragTime = null;
    musicStore.seekTo(target);
  }

  function onCancel() {
    dragging = false;
    dragTime = null;
  }
</script>

<!-- The touch area is much taller than the visible bar so it is easy to hit.
     Touch events must not reach the swipeable carousel behind it. -->
<div
  class="seek-area"
  role="slider"
  aria-label="Seek"
  aria-valuemin="0"
  aria-valuemax={Math.round(duration)}
  aria-valuenow={Math.round(currentTime)}
  tabindex="-1"
  on:pointerdown={onDown}
  on:pointermove={onMove}
  on:pointerup={onUp}
  on:pointercancel={onCancel}
  on:touchstart|stopPropagation
  on:touchmove|stopPropagation
  on:touchend|stopPropagation
>
  <div class="relative w-full h-2 bg-gray-200" bind:this={track}>
    <div
      class="absolute top-0 left-0 h-full bg-green-600 ease-in-out"
      style="width: {shownValue}%; transition: {dragging ? 'none' : 'width 100ms'}"
    ></div>
    {#if dragging}
      <div class="thumb" style="left: {shownValue}%"></div>
    {/if}
  </div>
</div>

<style>
  .seek-area {
    padding: 0.875rem 0;
    margin: -0.875rem 0;
    touch-action: none;
    position: relative;
    z-index: 1;
    cursor: pointer;
  }

  .thumb {
    position: absolute;
    top: 50%;
    width: 0.75rem;
    height: 1.5rem;
    background: #ffffff;
    transform: translate(-50%, -50%);
    pointer-events: none;
  }
</style>
