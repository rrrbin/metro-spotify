import { writable, get } from 'svelte/store';
import { mediaServiceBridge } from '../lib/media-service.js';
import { getPlayerId } from '../lib/browser.js';

// Music store for managing playback state
class MusicStore {
  constructor() {
    this.currentTrack = writable(null);
    this.isPlaying = writable(false);
    this.playbackProgress = writable({ currentTime: 0, duration: 0, seekValue: 0 });
    this.queue = writable([]);
    this.currentIndex = writable(-1);
    this.spotifyApi = null;
    this.selectedDeviceId = null;
    // Output device: null means the in-app Metro Spotify player on this phone.
    // Otherwise the id of another Spotify Connect device the user picked (or
    // that the account is actively playing on).
    this.remoteDeviceId = null;
    this.outputDevice = writable(null); // {id, name, type} of the external device, or null
    this.outputDevices = writable([]); // devices listed in the picker
    this.deviceSyncPausedUntil = 0;
    this.seekPausedUntil = 0; // ignore polled progress right after a seek
    this.serviceType = writable(null);
    this.userNavigatedAway = false; // Flag to prevent polling from restoring track
    this.isBuffering = writable(false); // Flag to track when track is loading/buffering
    this.isTogglingPlayPause = false; // Flag to prevent polling from overriding play/pause state during toggle
    this.playPauseToggleTimeout = null; // Timeout to clear the toggle flag
    this.isTogglingShuffle = false; // Flag to prevent polling from overriding shuffle state during toggle
    this.isCyclingRepeat = false; // Flag to prevent polling from overriding repeat state during cycle
    this.hasRestoredPreferences = false; // Flag to track if we've restored preferences from localStorage
    this.justAppliedPreferences = false; // Flag to prevent polling from overriding preferences right after applying them
    this.preferencesApplyTimeout = null; // Timeout to clear the justAppliedPreferences flag
    
    // Shuffle system: cache original and shuffled orders
    this.originalQueue = []; // Original track order
    this.shuffledQueue = []; // Shuffled track order
    
    // Load shuffle and repeat preferences from localStorage
    let savedShuffle = false;
    if (typeof window !== 'undefined') {
      const shuffleValue = localStorage.getItem('metro_spotify_shuffle');
      savedShuffle = shuffleValue === 'true';
    }
    const savedRepeat = typeof window !== 'undefined' ? localStorage.getItem('metro_spotify_repeat') : null;
    
    this.shuffle = writable(savedShuffle); // Shuffle state: on or off
    this.repeat = writable(savedRepeat && ['off', 'all', 'one'].includes(savedRepeat) ? savedRepeat : 'off'); // Repeat state: 'off', 'all', 'one'
    
    // Subscribe to changes and save to localStorage
    this.shuffle.subscribe(value => {
      if (typeof window !== 'undefined') {
        localStorage.setItem('metro_spotify_shuffle', value.toString());
      }
    });
    
    this.repeat.subscribe(value => {
      if (typeof window !== 'undefined') {
        localStorage.setItem('metro_spotify_repeat', value);
      }
    });
    this.rateLimitBackoff = 0; // Backoff time in ms when rate limited
    this.consecutiveErrors = 0; // Track consecutive errors for backoff
    
    // Simple interpolation for smooth seekbar between API updates
    this.interpolationInterval = null;
    this.lastApiTime = 0; // Last time from API (in seconds)
    this.lastApiTimestamp = 0; // When we got the last API update (Date.now())
    
    this.pollingInterval = null;
    this.startPolling();
    this.startInterpolation();
    
    // Subscribe to track and playback state changes to update media service
    this.currentTrack.subscribe(track => this._onTrackChange(track));
    this.isPlaying.subscribe(playing => this._onPlaybackStateChange(playing));
  }
  
  _onTrackChange(track) {
    if (track) {
      const trackName = track.name || '';
      const artistName = track.artists && track.artists.length > 0 
        ? track.artists.map(a => a.name).join(', ') 
        : '';
      const playing = this.getCurrentState().isPlaying;
      mediaServiceBridge.updateMetadata(trackName, artistName, playing);
    }
  }
  
  _onPlaybackStateChange(playing) {
    const track = this.getCurrentState().currentTrack;
    if (track) {
      const trackName = track.name || '';
      const artistName = track.artists && track.artists.length > 0 
        ? track.artists.map(a => a.name).join(', ') 
        : '';
      mediaServiceBridge.updatePlaybackState(playing);
      mediaServiceBridge.updateMetadata(trackName, artistName, playing);
    } else if (!playing) {
      // If no track and not playing, stop the service
      mediaServiceBridge.stopService();
    }
  }

  setSpotifyApi(api) {
    this.spotifyApi = api;
  }

  setSelectedDeviceId(deviceId) {
    // A missing id must not overwrite a known player id
    if (deviceId === null && this.selectedDeviceId) {
      console.log('Ignoring null device id, keeping', this.selectedDeviceId);
      return;
    }
    this.selectedDeviceId = deviceId;
  }

  async ensureMetroSpotifyDevice() {
    if (!this.spotifyApi) {
      throw new Error('Spotify API not initialized');
    }

    // An external output device is selected: nothing to check on the phone
    if (this.remoteDeviceId) {
      return true;
    }

    // Log current state
    console.log('🔍 ensureMetroSpotifyDevice called');
    console.log('📱 Current selectedDeviceId in music store:', this.selectedDeviceId);
    console.log('🎵 window.spotifyPlayer exists:', typeof window !== 'undefined' && !!window.spotifyPlayer);


    // CRITICAL: If we already have a device ID set (from ready event), use it directly
    // The device_id from the 'ready' event IS the Metro Spotify web player
    // We MUST trust it completely - don't verify or clear it
    if (this.selectedDeviceId) {
      console.log('✅ Using Metro Spotify device ID from ready event:', this.selectedDeviceId);
      
      
      return true;
    }

    // If we don't have a device ID, try to get it from the player directly
    // The player should have fired 'ready' event with device_id
    if (typeof window !== 'undefined' && window.spotifyPlayer) {
      try {
        console.log('⏳ Waiting for player ready event...');
        // Wait a bit for the ready event to fire if it hasn't yet
        await new Promise(resolve => setTimeout(resolve, 500));
        
        // Check if device_id was set by the ready event
        if (this.selectedDeviceId) {
          console.log('✅ Got device ID from player ready event:', this.selectedDeviceId);
          return true;
        }
        
        console.warn('⚠️ Player exists but device_id not set - player may not be ready yet');
      } catch (error) {
        console.log('Player not ready yet:', error.message);
      }
    } else {
      console.warn('⚠️ window.spotifyPlayer not found - Metro Spotify web player may not be initialized');
    }

    // Need to find the Metro Spotify web player from device list
    // Only devices with names starting with "Metro Spotify" should be used
    const maxRetries = 5;
    const retryDelay = 1000; // 1 second
    
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const devices = await this.spotifyApi.getMyDevices();
        const availableDevices = devices.devices || [];
        
        // Get player ID to match the correct device for this tab
        const playerId = getPlayerId();
        
        // First, try to find by player ID (exact match for this tab)
        let metroPlayer = null;
        if (playerId) {
          metroPlayer = availableDevices.find(
            (device) => device.name === `Metro Spotify (${playerId})`
          );
        }
        
        // If not found by ID, try to find by name starting with "Metro Spotify"
        if (!metroPlayer) {
          metroPlayer = availableDevices.find(
            (device) => device.name === 'Metro Spotify' || device.name.startsWith('Metro Spotify')
          );
        }

        // DO NOT fall back to other devices - only use Metro Spotify devices
        // This ensures audio always plays from the Metro player itself

        if (metroPlayer) {
          this.selectedDeviceId = metroPlayer.id;
          console.log('✅ Metro Spotify web player found and selected:', metroPlayer.id, metroPlayer.name);
          return true;
        }
        
        // If not found and not the last attempt, wait and retry
        if (attempt < maxRetries - 1) {
          console.log(`⏳ Metro Spotify device not found, retrying in ${retryDelay}ms... (attempt ${attempt + 1}/${maxRetries})`);
          console.log('Available devices:', availableDevices.map(d => ({ name: d.name, type: d.type, id: d.id, is_active: d.is_active })));
          await new Promise(resolve => setTimeout(resolve, retryDelay));
        }
      } catch (error) {
        console.error('Error ensuring Metro Spotify device:', error);
        // If it's the last attempt, throw the error
        if (attempt === maxRetries - 1) {
          throw new Error('Metro Spotify device not found. Please ensure the web player is connected and try again.');
        }
        // Otherwise, wait and retry
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      }
    }
    
    // If we get here, all retries failed
    throw new Error('Metro Spotify device not found after multiple attempts. Please ensure the web player is connected and try again.');
  }

  // Where playback commands go: the external device if one is selected,
  // otherwise the in-app Metro Spotify player.
  get targetDeviceId() {
    return this.remoteDeviceId || this.selectedDeviceId;
  }

  // Lists the account's Spotify Connect devices (one API request). Call it when
  // the user opens the device picker, not on a timer.
  async loadOutputDevices() {
    if (!this.spotifyApi) {
      throw new Error('Spotify API not initialized');
    }
    const response = await this.spotifyApi.getMyDevices();
    const devices = [];

    if (this.selectedDeviceId) {
      devices.push({
        id: this.selectedDeviceId,
        name: 'This phone',
        type: 'Smartphone',
        isThisPlayer: true,
        isCurrent: !this.remoteDeviceId,
        isRestricted: false
      });
    }

    for (const d of response.devices || []) {
      // Other "Metro Spotify (...)" entries are this app's own players
      // (this phone or stale sessions), so they are not offered as outputs.
      if ((d.name || '').startsWith('Metro Spotify')) continue;
      devices.push({
        id: d.id,
        name: d.name,
        type: d.type,
        isThisPlayer: false,
        isCurrent: d.id === this.remoteDeviceId,
        isRestricted: !!d.is_restricted
      });
    }

    this.outputDevices.set(devices);
    return devices;
  }

  // Moves playback to the chosen device. Throws (after restoring the previous
  // selection) when Spotify refuses the transfer.
  async selectOutputDevice(device) {
    if (!this.spotifyApi) {
      throw new Error('Spotify API not initialized');
    }
    const targetId = device.isThisPlayer ? this.selectedDeviceId : device.id;
    if (!targetId) {
      throw new Error('Metro Spotify device not available');
    }

    // Browsers only let the in-app player start audio after a user gesture, and
    // this runs straight from the tap on the picker row
    if (device.isThisPlayer && typeof window !== 'undefined' && window.spotifyPlayer?.activateElement) {
      try {
        window.spotifyPlayer.activateElement();
      } catch (e) {
        // not critical
      }
    }

    const previousRemoteId = this.remoteDeviceId;
    const previousDevice = get(this.outputDevice);
    const wasPlaying = this.getCurrentState().isPlaying;

    // Ignore the device reported by polling while the transfer settles
    this.deviceSyncPausedUntil = Date.now() + 5000;
    this.remoteDeviceId = device.isThisPlayer ? null : device.id;
    this.outputDevice.set(
      device.isThisPlayer ? null : { id: device.id, name: device.name, type: device.type }
    );

    // A device that has been idle (or the in-app player right after playback moved
    // away from it) can answer 404 at first, so retry a few times before giving up.
    const maxAttempts = 4;
    let transferError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.spotifyApi.transferMyPlayback([targetId], { play: wasPlaying });
        transferError = null;
        break;
      } catch (error) {
        transferError = error;
        if (!error || error.status !== 404 || attempt === maxAttempts) break;
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
    }

    // Spotify answers a transfer with 500 when the account's current device is in a
    // broken state (for example a dormant official app). Starting the current track
    // on the target directly does not depend on that state, so try that instead.
    if (transferError && transferError.status >= 500) {
      const state = this.getCurrentState();
      const track = state.currentTrack;
      if (track && track.uri) {
        try {
          await this.spotifyApi.play({
            device_id: targetId,
            uris: [track.uri],
            position_ms: Math.round((state.playbackProgress?.currentTime || 0) * 1000)
          });
          if (!wasPlaying) {
            await this.spotifyApi.pause({ device_id: targetId }).catch(() => {});
          }
          transferError = null;
        } catch (fallbackError) {
          console.error('Fallback play on target device failed:', fallbackError);
        }
      }
    }

    if (transferError) {
      this.remoteDeviceId = previousRemoteId;
      this.outputDevice.set(previousDevice);
      this.deviceSyncPausedUntil = 0;
      throw transferError;
    }

    // Keep ignoring the polled device while the transfer settles
    this.deviceSyncPausedUntil = Date.now() + 4000;

    // Refresh soon so the UI reflects the new device
    setTimeout(() => {
      this.updateCurrentTrack().catch(() => {});
    }, 1500);
  }

  // Keep the controls pointed at the device that is really playing (for example
  // after the output was switched in the official Spotify app).
  _syncOutputDevice(device) {
    if (Date.now() < this.deviceSyncPausedUntil) return;
    if (!device || !device.id || device.is_restricted) return;

    if (device.id === this.selectedDeviceId) {
      if (this.remoteDeviceId) {
        this.remoteDeviceId = null;
        this.outputDevice.set(null);
      }
    } else if (this.remoteDeviceId !== device.id) {
      this.remoteDeviceId = device.id;
      this.outputDevice.set({ id: device.id, name: device.name, type: device.type });
    }
  }

  // Fisher-Yates shuffle algorithm
  _shuffleArray(array) {
    const shuffled = [...array];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
  }

  // Apply shuffle to queue while keeping current track in place
  _applyShuffleToQueue() {
    const state = this.getCurrentState();
    const isShuffled = state.shuffle;
    
    if (!isShuffled) {
      // Restore original order
      if (this.originalQueue.length > 0) {
        this.queue.set([...this.originalQueue]);
        // Update current index based on current track
        if (state.currentTrack) {
          const currentUri = state.currentTrack.uri;
          const newIndex = this.originalQueue.findIndex(t => t.uri === currentUri);
          if (newIndex >= 0) {
            this.currentIndex.set(newIndex);
          }
        }
      }
    } else {
      // Apply shuffle
      if (this.originalQueue.length > 0) {
        // If we have a current track, keep it first and shuffle the rest
        let shuffled;
        if (state.currentTrack) {
          const currentUri = state.currentTrack.uri;
          const currentTrack = this.originalQueue.find(t => t.uri === currentUri);
          if (currentTrack) {
            const remainingTracks = this.originalQueue.filter(t => t.uri !== currentUri);
            const shuffledRemaining = this._shuffleArray(remainingTracks);
            shuffled = [currentTrack, ...shuffledRemaining];
            this.currentIndex.set(0);
          } else {
            // Current track not found in original queue, just shuffle everything
            shuffled = this._shuffleArray(this.originalQueue);
          }
        } else {
          // No current track, just shuffle everything
          shuffled = this._shuffleArray(this.originalQueue);
        }
        this.shuffledQueue = shuffled;
        this.queue.set([...shuffled]);
      }
    }
  }

  setQueue(tracks) {
    // Store original order
    this.originalQueue = [...tracks];
    
    // Apply shuffle if enabled
    const state = this.getCurrentState();
    if (state.shuffle) {
      const shuffled = this._shuffleArray(tracks);
      this.shuffledQueue = shuffled;
      this.queue.set(shuffled);
    } else {
      this.queue.set([...tracks]);
    }
  }

  async playTrack(track, index = -1, allTracks = []) {
    if (!this.spotifyApi) {
      throw new Error('Spotify API not initialized');
    }

    // ABSOLUTELY ensure we're using Metro Spotify device before playing
    await this.ensureMetroSpotifyDevice();

    if (!this.targetDeviceId) {
      throw new Error('Metro Spotify device not available');
    }

    // Set buffering state when starting to play
    this.isBuffering.set(true);

    try {
      // If we have a list of tracks, play the selected one and queue the rest
      if (allTracks.length > 0) {
        // Find the index of the track to play
        const playIndex = index >= 0 ? index : allTracks.findIndex(t => t.uri === track.uri);
        const actualIndex = playIndex >= 0 ? playIndex : 0;
        
        // Apply saved shuffle preference BEFORE playing (so queue is shuffled correctly)
        const savedShuffle = typeof window !== 'undefined' ? localStorage.getItem('metro_spotify_shuffle') === 'true' : false;
        if (savedShuffle !== this.getCurrentState().shuffle) {
          this.shuffle.set(savedShuffle);
        }
        
        // Store the original order
        this.originalQueue = [...allTracks];
        
        // Apply shuffle if enabled - we manage shuffle ourselves, so turn off Spotify's shuffle
        const shuffleEnabled = this.getCurrentState().shuffle;
        let tracksToPlay = [...allTracks];
        let queueIndex = actualIndex;
        
        if (shuffleEnabled) {
          // Keep the current track first, shuffle the rest
          const currentTrackItem = allTracks[actualIndex];
          const remainingTracks = allTracks.filter((_, idx) => idx !== actualIndex);
          const shuffledRemaining = this._shuffleArray(remainingTracks);
          tracksToPlay = [currentTrackItem, ...shuffledRemaining];
          this.shuffledQueue = tracksToPlay;
          queueIndex = 0;
        } else {
          this.shuffledQueue = [];
        }
        
        // Get URIs from the tracks (shuffled or original order)
        // Start from the selected track position in the ordered list
        const startIndex = shuffleEnabled ? 0 : queueIndex;
        const urisToSend = tracksToPlay.slice(startIndex).map(t => t.uri);
        
        // Spotify API has a limit of ~50 URIs per request to avoid 413 errors
        const MAX_URIS_PER_REQUEST = 50;
        const urisToPlay = urisToSend.slice(0, MAX_URIS_PER_REQUEST);
        
        // Play the selected track and first batch of tracks
        console.log('🔵 playTrack: Calling spotifyApi.play() with URIs:', { urisCount: urisToPlay.length, firstUri: urisToPlay[0], deviceId: this.targetDeviceId });
        try {
          await this.spotifyApi.play({
            device_id: this.targetDeviceId,
            uris: urisToPlay
          });
          console.log('✅ playTrack: spotifyApi.play() completed successfully');
        } catch (playError) {
          console.error('❌ playTrack: Error calling play():', playError);
          console.error('❌ playTrack: Error details:', { message: playError.message, status: playError.status });
          throw playError;
        }
        
        // Update queue and index
        console.log('🔵 playTrack: Updating queue and index:', { queueLength: tracksToPlay.length, queueIndex });
        this.queue.set(tracksToPlay);
        this.currentIndex.set(queueIndex);
      } else {
        // Apply saved shuffle preference
        const savedShuffle = typeof window !== 'undefined' ? localStorage.getItem('metro_spotify_shuffle') === 'true' : false;
        if (savedShuffle !== this.getCurrentState().shuffle) {
          this.shuffle.set(savedShuffle);
        }
        
        // If no list provided, just play the single track
        console.log('🔵 playTrack: Calling spotifyApi.play() with single track:', { trackUri: track.uri, deviceId: this.targetDeviceId });
        try {
          await this.spotifyApi.play({
            device_id: this.targetDeviceId,
            uris: [track.uri]
          });
          console.log('✅ playTrack: spotifyApi.play() (single track) completed successfully');
        } catch (playError) {
          console.error('❌ playTrack: Error calling play() (single track):', playError);
          console.error('❌ playTrack: Error details:', { message: playError.message, status: playError.status });
          throw playError;
        }
        
        // Store just this track in queue
        this.originalQueue = [track];
        this.queue.set([track]);
        this.currentIndex.set(0);
      }

      this.userNavigatedAway = false; // Reset flag when user plays a track
      this.currentTrack.set(track);
      this.serviceType.set(track.type || 'spotify');
      this.isPlaying.set(true);
      
      // Apply saved shuffle and repeat preferences
      // Do this after playback starts to ensure device is ready
      setTimeout(async () => {
        try {
          // Ensure device is still set
          if (!this.targetDeviceId) {
            await this.ensureMetroSpotifyDevice();
          }
          
          if (!this.targetDeviceId) {
            console.warn('Cannot apply shuffle/repeat preferences: No device available');
            return;
          }
          
          const savedRepeat = typeof window !== 'undefined' ? localStorage.getItem('metro_spotify_repeat') : 'off';
          
          // Apply repeat preference
          if (savedRepeat && ['off', 'all', 'one'].includes(savedRepeat)) {
            const currentRepeat = this.getCurrentState().repeat;
            if (savedRepeat !== currentRepeat) {
              console.log('🔄 Applying saved repeat preference:', savedRepeat);
              const spotifyRepeatState = savedRepeat === 'one' ? 'track' : savedRepeat === 'all' ? 'context' : 'off';
              await this.spotifyApi.setRepeat(spotifyRepeatState, { device_id: this.targetDeviceId });
              this.repeat.set(savedRepeat);
              // Set flag to prevent polling from overriding this for a few seconds
              this.justAppliedPreferences = true;
              if (this.preferencesApplyTimeout) {
                clearTimeout(this.preferencesApplyTimeout);
              }
              this.preferencesApplyTimeout = setTimeout(() => {
                this.justAppliedPreferences = false;
              }, 3000);
            }
          }
        } catch (error) {
          console.error('Error applying saved shuffle/repeat preferences:', error);
        }
      }, 500);
      
      // Start media service
      const trackName = track.name || '';
      const artistName = track.artists && track.artists.length > 0 
        ? track.artists.map(a => a.name).join(', ') 
        : '';
      mediaServiceBridge.startService(trackName, artistName, true);
      
      // Clear buffering after a short delay to allow playback to start
      // The polling will detect when playback actually starts and clear it
      setTimeout(() => {
        this.updateCurrentTrack();
      }, 500);
    } catch (error) {
      console.error('Error playing track:', error);
      this.isBuffering.set(false);
      throw error;
    }
  }

  async togglePlayPause() {
    if (!this.spotifyApi) {
      console.error('Spotify API not initialized');
      return;
    }

    // Validate device_id early
    if (!this.targetDeviceId) {
      console.error('No device selected');
      return;
    }

    // Ensure we're using Metro Spotify device (but don't block on it if it fails)
    try {
      await this.ensureMetroSpotifyDevice();
    } catch (error) {
      console.error('Error ensuring device:', error);
      // Continue anyway - device might already be set
    }

    // Set flag to prevent polling from overriding state during toggle
    this.isTogglingPlayPause = true;
    
    // Clear any existing timeout
    if (this.playPauseToggleTimeout) {
      clearTimeout(this.playPauseToggleTimeout);
    }
    
    // Get current state first to determine what action to take
    let currentState;
    try {
      currentState = await this.spotifyApi.getMyCurrentPlaybackState();
    } catch (error) {
      console.error('Error getting current playback state:', error);
      this.isTogglingPlayPause = false;
      return;
    }

    // Determine the action based on current state
    const shouldPlay = !currentState.is_playing;
    const newPlayingState = shouldPlay;

    // Optimistically update the state immediately for responsive UI
    this.isPlaying.set(newPlayingState);

    try {
      // Perform the action directly - no need to check state again
      if (shouldPlay) {
        await this.spotifyApi.play({ device_id: this.targetDeviceId });
      } else {
        await this.spotifyApi.pause({ device_id: this.targetDeviceId });
      }
      
      // Update track state after a short delay to sync with API
      setTimeout(async () => {
        try {
          await this.updateCurrentTrack();
        } catch (error) {
          // Ignore errors in update - not critical
        }
      }, 200);
      
      // Clear the flag after a shorter delay
      this.playPauseToggleTimeout = setTimeout(() => {
        this.isTogglingPlayPause = false;
        this.playPauseToggleTimeout = null;
      }, 1500);
    } catch (apiError) {
      console.error('Error toggling play/pause:', apiError);
      
      // Handle JSON parsing errors gracefully
      if (apiError.message && apiError.message.includes('JSON')) {
        console.warn('⚠️ JSON parsing error (may be harmless), verifying state...');
        // Check state after a short delay to see if action succeeded
        setTimeout(async () => {
          try {
            const checkState = await this.spotifyApi.getMyCurrentPlaybackState();
            if (checkState.is_playing === newPlayingState) {
              console.log('✅ Play/pause succeeded despite JSON error');
              await this.updateCurrentTrack();
            } else {
              // Revert if state doesn't match
              this.isPlaying.set(!newPlayingState);
            }
          } catch (checkError) {
            console.error('Error checking playback state:', checkError);
            this.isPlaying.set(!newPlayingState);
          }
          this.isTogglingPlayPause = false;
        }, 300);
      } else {
        // For other errors, revert immediately
        this.isPlaying.set(!newPlayingState);
        this.isTogglingPlayPause = false;
        if (this.playPauseToggleTimeout) {
          clearTimeout(this.playPauseToggleTimeout);
          this.playPauseToggleTimeout = null;
        }
      }
    }
  }

  async playNext() {
    console.log('🔵 playNext() called');
    if (!this.spotifyApi) {
      console.error('❌ playNext: Spotify API not initialized');
      return;
    }

    // Ensure we're using Metro Spotify device
    console.log('🔵 playNext: Ensuring Metro Spotify device...');
    await this.ensureMetroSpotifyDevice();

    if (!this.targetDeviceId) {
      console.error('❌ playNext: No device selected');
      return;
    }
    console.log('✅ playNext: Device available:', this.targetDeviceId);

    // Set buffering state when skipping
    console.log('🔵 playNext: Setting buffering state to true');
    this.isBuffering.set(true);

    try {
      // Get current queue state
      const queue = this.getCurrentState().queue;
      const currentIdx = this.getCurrentState().currentIndex;
      console.log('🔵 playNext: Queue state:', { queueLength: queue.length, currentIdx, hasNext: queue.length > 0 && currentIdx >= 0 && currentIdx < queue.length - 1 });
      
      // Check if there's a next track in our queue
      if (queue.length > 0 && currentIdx >= 0 && currentIdx < queue.length - 1) {
        const nextIndex = currentIdx + 1;
        const nextTrack = queue[nextIndex];
        console.log('🔵 playNext: Playing next track from queue:', { nextIndex, trackName: nextTrack?.name, trackUri: nextTrack?.uri });
        
        // Play the next track from our queue
        console.log('🔵 playNext: Calling spotifyApi.play()...');
        await this.spotifyApi.play({
          device_id: this.targetDeviceId,
          uris: [nextTrack.uri]
        });
        console.log('✅ playNext: spotifyApi.play() completed successfully');
        
        // Update index and track
        console.log('🔵 playNext: Updating index and track state...');
        this.currentIndex.set(nextIndex);
        this.currentTrack.set(nextTrack);
        this.isPlaying.set(true);
        console.log('✅ playNext: State updated', { nextIndex, trackName: nextTrack?.name });
        
        // Update track state after a delay to allow playback to start
        console.log('🔵 playNext: Scheduling updateCurrentTrack() in 500ms...');
        setTimeout(() => {
          console.log('🔵 playNext: Calling updateCurrentTrack()...');
          this.updateCurrentTrack();
        }, 500);
      } else {
        // Fallback to Spotify's skip if no queue
        console.log('🔵 playNext: No queue or at end, using Spotify skipToNext');
        await this.spotifyApi.skipToNext({ device_id: this.targetDeviceId });
        await this.updateCurrentTrack();
      }
    } catch (error) {
      console.error('❌ playNext: Error playing next:', error);
      console.error('❌ playNext: Error details:', { message: error.message, status: error.status, stack: error.stack });
      // Clear buffering on error
      this.isBuffering.set(false);
    }
  }

  async playPrevious() {
    console.log('🔵 playPrevious() called');
    if (!this.spotifyApi) {
      console.error('❌ playPrevious: Spotify API not initialized');
      return;
    }

    // Ensure we're using Metro Spotify device
    console.log('🔵 playPrevious: Ensuring Metro Spotify device...');
    await this.ensureMetroSpotifyDevice();

    if (!this.targetDeviceId) {
      console.error('❌ playPrevious: No device selected');
      return;
    }
    console.log('✅ playPrevious: Device available:', this.targetDeviceId);

    // Set buffering state when skipping
    console.log('🔵 playPrevious: Setting buffering state to true');
    this.isBuffering.set(true);

    try {
      // Get current queue state
      const queue = this.getCurrentState().queue;
      const currentIdx = this.getCurrentState().currentIndex;
      console.log('🔵 playPrevious: Queue state:', { queueLength: queue.length, currentIdx, hasPrevious: queue.length > 0 && currentIdx > 0 });
      
      // Check if there's a previous track in our queue
      if (queue.length > 0 && currentIdx > 0) {
        const prevIndex = currentIdx - 1;
        const prevTrack = queue[prevIndex];
        console.log('🔵 playPrevious: Playing previous track from queue:', { prevIndex, trackName: prevTrack?.name, trackUri: prevTrack?.uri });
        
        // Play the previous track from our queue
        console.log('🔵 playPrevious: Calling spotifyApi.play()...');
        await this.spotifyApi.play({
          device_id: this.targetDeviceId,
          uris: [prevTrack.uri]
        });
        console.log('✅ playPrevious: spotifyApi.play() completed successfully');
        
        // Update index and track
        console.log('🔵 playPrevious: Updating index and track state...');
        this.currentIndex.set(prevIndex);
        this.currentTrack.set(prevTrack);
        this.isPlaying.set(true);
        console.log('✅ playPrevious: State updated', { prevIndex, trackName: prevTrack?.name });
        
        // Update track state after a delay to allow playback to start
        console.log('🔵 playPrevious: Scheduling updateCurrentTrack() in 500ms...');
        setTimeout(() => {
          console.log('🔵 playPrevious: Calling updateCurrentTrack()...');
          this.updateCurrentTrack();
        }, 500);
      } else {
        // Fallback to Spotify's skip if no queue
        console.log('🔵 playPrevious: No queue or at start, using Spotify skipToPrevious');
        await this.spotifyApi.skipToPrevious({ device_id: this.targetDeviceId });
        await this.updateCurrentTrack();
      }
    } catch (error) {
      console.error('❌ playPrevious: Error playing previous:', error);
      console.error('❌ playPrevious: Error details:', { message: error.message, status: error.status, stack: error.stack });
      // Clear buffering on error
      this.isBuffering.set(false);
    }
  }

  async updateCurrentTrack() {
    if (!this.spotifyApi) {
      console.log('🟡 updateCurrentTrack: No Spotify API');
      return;
    }
    
    // Don't update if user explicitly navigated away
    if (this.userNavigatedAway) {
      console.log('🟡 updateCurrentTrack: User navigated away');
      return;
    }

    // Skip if we're in rate limit backoff
    if (this.rateLimitBackoff > 0) {
      console.log('🟡 updateCurrentTrack: Rate limit backoff active');
      return;
    }

    try {
      console.log('🔵 updateCurrentTrack: Fetching playback state from API...');
      const state = await this.spotifyApi.getMyCurrentPlaybackState();
      console.log('🔵 updateCurrentTrack: Got playback state:', { 
        hasItem: !!state.item, 
        isPlaying: state.is_playing, 
        progressMs: state.progress_ms,
        trackName: state.item?.name,
        trackUri: state.item?.uri 
      });
      
      // Reset error counter on success
      this.consecutiveErrors = 0;
      this.rateLimitBackoff = 0;

      // Follow the device the account is really playing on
      if (state && state.device) {
        this._syncOutputDevice(state.device);
      }
      
      if (state.item) {
        const track = {
          ...state.item,
          type: 'spotify'
        };
        
        this.currentTrack.set(track);
        this.serviceType.set('spotify');
        
        // Don't override play/pause state if we're in the middle of a toggle action
        // This prevents race conditions where polling overrides optimistic state updates
        if (!this.isTogglingPlayPause) {
          this.isPlaying.set(state.is_playing);
        }
        
        // Update current index if we have a queue
        const queue = this.getCurrentState().queue;
        if (queue.length > 0) {
          const trackIndex = queue.findIndex(t => t.uri === track.uri);
          if (trackIndex >= 0) {
            this.currentIndex.set(trackIndex);
          }
        }
        
        // Update progress directly from API
        // Right after a seek the API can still report the old position
        if (Date.now() >= this.seekPausedUntil) {
          const currentTime = state.progress_ms / 1000;
          const duration = state.item.duration_ms / 1000;
        
          // Store for interpolation
          this.lastApiTime = currentTime;
          this.lastApiTimestamp = Date.now();
        
          const progress = {
            currentTime: currentTime,
            duration: duration,
            seekValue: (currentTime / duration) * 100
          };
          this.playbackProgress.set(progress);
        }
        
        // Don't read shuffle state from API - we manage it ourselves
        // Shuffle state is stored in localStorage and managed internally
        if (typeof state.repeat_state !== 'undefined' && !this.isCyclingRepeat && !this.justAppliedPreferences) {
          // Convert Spotify's repeat state to our format
          // 'off' -> 'off', 'context' -> 'all', 'track' -> 'one'
          const repeatState = state.repeat_state === 'track' ? 'one' : 
                             state.repeat_state === 'context' ? 'all' : 'off';
          
          // Restore saved repeat preference on first detection if it differs from API
          if (!this.hasRestoredPreferences) {
            const savedRepeat = typeof window !== 'undefined' ? localStorage.getItem('metro_spotify_repeat') : 'off';
            if (savedRepeat && ['off', 'all', 'one'].includes(savedRepeat) && savedRepeat !== repeatState) {
              // Restore saved repeat preference
              setTimeout(async () => {
                try {
                  if (!this.targetDeviceId) {
                    await this.ensureMetroSpotifyDevice();
                  }
                  if (this.targetDeviceId) {
                    console.log('🔄 Restoring saved repeat preference:', savedRepeat);
                    const spotifyRepeatState = savedRepeat === 'one' ? 'track' : savedRepeat === 'all' ? 'context' : 'off';
                    await this.spotifyApi.setRepeat(spotifyRepeatState, { device_id: this.targetDeviceId });
                    this.repeat.set(savedRepeat);
                  }
                } catch (error) {
                  console.error('Error restoring repeat preference:', error);
                  // Fall back to API state if restore fails
                  this.repeat.set(repeatState);
                }
              }, 500);
            } else {
              // API state matches saved preference, just update
              this.repeat.set(repeatState);
            }
          } else {
            // Already restored, just sync with API
            this.repeat.set(repeatState);
          }
        }
        
        // Clear buffering state when we detect playback has started (progress > 0 or is_playing)
        const isBuffering = this.getCurrentState().isBuffering;
        const shouldClearBuffering = state.progress_ms > 0 || state.is_playing;
        console.log('🔵 updateCurrentTrack: Buffering check:', { isBuffering, progressMs: state.progress_ms, isPlaying: state.is_playing, shouldClearBuffering });
        if (isBuffering && shouldClearBuffering) {
          console.log('✅ updateCurrentTrack: Clearing buffering state');
          this.isBuffering.set(false);
        } else if (isBuffering) {
          console.log('🟡 updateCurrentTrack: Still buffering, not clearing yet');
        }
      }
    } catch (error) {
      console.error('❌ updateCurrentTrack: Error fetching playback state:', error);
      console.error('❌ updateCurrentTrack: Error details:', { message: error.message, status: error.status });
      // Handle rate limiting (429 errors)
      if (error.status === 429) {
        this.consecutiveErrors++;
        // Exponential backoff: 5s, 10s, 20s, 30s (max)
        const backoffTime = Math.min(30000, 5000 * Math.pow(2, this.consecutiveErrors - 1));
        this.rateLimitBackoff = backoffTime;
        console.warn(`⚠️ Rate limited (429). Backing off for ${backoffTime / 1000}s. Consecutive errors: ${this.consecutiveErrors}`);
        
        // Clear backoff after the delay
        setTimeout(() => {
          this.rateLimitBackoff = 0;
          console.log('✅ Rate limit backoff cleared, resuming polling');
        }, backoffTime);
      } else {
        // For other errors, just log but don't backoff as aggressively
        console.error('Error updating current track:', error);
        this.consecutiveErrors++;
        
        // If we have many consecutive errors, add a small backoff
        if (this.consecutiveErrors > 5) {
          this.rateLimitBackoff = 2000; // 2 second backoff
          setTimeout(() => {
            this.rateLimitBackoff = 0;
            this.consecutiveErrors = 0;
          }, 2000);
        }
      }
    }
  }

  startPolling() {
    if (this.pollingInterval) return;
    
    // Poll every 1 second for smooth seekbar updates
    const pollingInterval = 10000; // 10 seconds (Spotify Dev Mode quota)
    
    this.pollingInterval = setInterval(() => {
      if (this.spotifyApi && this.rateLimitBackoff === 0) {
        this.updateCurrentTrack();
      }
    }, pollingInterval);
  }

  stopPolling() {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
  }

  startInterpolation() {
    if (this.interpolationInterval) return;
    
    // Smooth interpolation between API updates (every 100ms)
    this.interpolationInterval = setInterval(() => {
      const currentState = this.getCurrentState();
      
      // Only interpolate if playing and not buffering
      if (currentState.isPlaying && !currentState.isBuffering && this.lastApiTimestamp > 0) {
        const now = Date.now();
        const elapsed = (now - this.lastApiTimestamp) / 1000; // elapsed seconds since last API update
        const interpolatedTime = this.lastApiTime + elapsed;
        const duration = currentState.playbackProgress.duration;
        
        if (duration > 0) {
          const progress = {
            currentTime: Math.min(interpolatedTime, duration),
            duration: duration,
            seekValue: (Math.min(interpolatedTime, duration) / duration) * 100
          };
          this.playbackProgress.set(progress);
        }
      }
    }, 100); // Update every 100ms for smooth animation
  }

  stopInterpolation() {
    if (this.interpolationInterval) {
      clearInterval(this.interpolationInterval);
      this.interpolationInterval = null;
    }
  }

  clear() {
    this.userNavigatedAway = true; // Set flag to prevent polling from restoring track
    this.currentTrack.set(null);
    this.isPlaying.set(false);
    this.serviceType.set(null);
    this.currentIndex.set(-1);
    this.queue.set([]);
    this.originalQueue = [];
    this.shuffledQueue = [];
    this.hasRestoredPreferences = false; // Reset flag when clearing
    this.justAppliedPreferences = false; // Reset flag when clearing
    if (this.preferencesApplyTimeout) {
      clearTimeout(this.preferencesApplyTimeout);
      this.preferencesApplyTimeout = null;
    }
    
    // Stop media service
    mediaServiceBridge.stopService();
  }

  getCurrentState() {
    let state = {
      currentTrack: null,
      isPlaying: false,
      queue: [],
      currentIndex: -1,
      serviceType: null,
      isBuffering: false,
      playbackProgress: { currentTime: 0, duration: 0, seekValue: 0 },
      shuffle: false,
      repeat: 'off'
    };
    
    this.currentTrack.subscribe(value => state.currentTrack = value)();
    this.isPlaying.subscribe(value => state.isPlaying = value)();
    this.queue.subscribe(value => state.queue = value)();
    this.currentIndex.subscribe(value => state.currentIndex = value)();
    this.serviceType.subscribe(value => state.serviceType = value)();
    this.isBuffering.subscribe(value => state.isBuffering = value)();
    this.playbackProgress.subscribe(value => state.playbackProgress = value)();
    this.shuffle.subscribe(value => state.shuffle = value)();
    this.repeat.subscribe(value => state.repeat = value)();
    
    return state;
  }

  // Jump to a position (seconds) in the current track, on whichever device plays.
  async seekTo(seconds) {
    if (!this.spotifyApi) return;
    const { duration } = this.getCurrentState().playbackProgress;
    if (!duration) return;

    const position = Math.max(0, Math.min(seconds, Math.max(duration - 1, 0)));

    // Show the new position straight away and keep it for the next polls
    this.seekPausedUntil = Date.now() + 2000;
    this.lastApiTime = position;
    this.lastApiTimestamp = Date.now();
    this.playbackProgress.set({
      currentTime: position,
      duration,
      seekValue: (position / duration) * 100
    });

    try {
      await this.spotifyApi.seek(Math.round(position * 1000), { device_id: this.targetDeviceId });
    } catch (error) {
      console.error('Error seeking:', error);
      this.seekPausedUntil = 0;
    }

    // Pick up the real position shortly after
    setTimeout(() => {
      this.updateCurrentTrack().catch(() => {});
    }, 2200);
  }

  async toggleShuffle() {
    if (!this.spotifyApi) {
      console.error('Cannot toggle shuffle: API not initialized');
      return;
    }
    
    // Set flag to prevent polling from overriding state during toggle
    this.isTogglingShuffle = true;
    
    try {
      // Ensure device is set
      await this.ensureMetroSpotifyDevice();
      
      if (!this.targetDeviceId) {
        console.error('Cannot toggle shuffle: No device selected');
        this.isTogglingShuffle = false;
        return;
      }
      
      const state = this.getCurrentState();
      const currentShuffle = state.shuffle;
      const newShuffleState = !currentShuffle;
      
      console.log('🔄 Toggling shuffle:', { from: currentShuffle, to: newShuffleState, deviceId: this.targetDeviceId });
      
      // Update shuffle state first (this will save to localStorage via subscription)
      this.shuffle.set(newShuffleState);
      
      // Apply shuffle to queue (reorder tracks in our internal queue)
      this._applyShuffleToQueue();
      
      // Turn OFF Spotify's shuffle since we're managing it ourselves
      await this.spotifyApi.setShuffle(false, { device_id: this.targetDeviceId });
      
      // Note: We don't update Spotify's queue mid-playback to avoid interrupting the current song
      // The queue order in our internal state is what matters for "up next" display and navigation
      // When the user skips tracks, Spotify will continue from its queue, but our queue order
      // is what's displayed and used for "up next" calculations
      
      console.log('✅ Shuffle toggled successfully');
      
      // Clear flag after a delay to allow API to catch up
      setTimeout(() => {
        this.isTogglingShuffle = false;
      }, 2000);
    } catch (error) {
      console.error('Error toggling shuffle:', error);
      // Revert on error
      const currentShuffle = this.getCurrentState().shuffle;
      this.shuffle.set(currentShuffle);
      this.isTogglingShuffle = false;
    }
  }

  async cycleRepeat() {
    if (!this.spotifyApi) {
      console.error('Cannot cycle repeat: API not initialized');
      return;
    }
    
    // Set flag to prevent polling from overriding state during cycle
    this.isCyclingRepeat = true;
    
    try {
      // Ensure device is set
      await this.ensureMetroSpotifyDevice();
      
      if (!this.targetDeviceId) {
        console.error('Cannot cycle repeat: No device selected');
        this.isCyclingRepeat = false;
        return;
      }
      
      const currentRepeat = this.getCurrentState().repeat;
      // Cycle: off -> all -> one -> off
      let nextRepeat;
      let spotifyRepeatState;
      
      if (currentRepeat === 'off') {
        nextRepeat = 'all';
        spotifyRepeatState = 'context';
      } else if (currentRepeat === 'all') {
        nextRepeat = 'one';
        spotifyRepeatState = 'track';
      } else {
        nextRepeat = 'off';
        spotifyRepeatState = 'off';
      }
      
      console.log('🔄 Cycling repeat:', { from: currentRepeat, to: nextRepeat, spotifyState: spotifyRepeatState, deviceId: this.targetDeviceId });
      
      // Optimistically update UI immediately
      this.repeat.set(nextRepeat);
      
      // Spotify API: setRepeat(state, options) where state is 'off', 'track', or 'context'
      await this.spotifyApi.setRepeat(spotifyRepeatState, { device_id: this.targetDeviceId });
      
      console.log('✅ Repeat cycled successfully');
      
      // Clear flag after a delay to allow API to catch up
      setTimeout(() => {
        this.isCyclingRepeat = false;
      }, 2000);
    } catch (error) {
      console.error('Error cycling repeat:', error);
      // Revert on error
      const currentRepeat = this.getCurrentState().repeat;
      this.repeat.set(currentRepeat);
      this.isCyclingRepeat = false;
    }
  }
}

export const musicStore = new MusicStore();
export const currentTrack = musicStore.currentTrack;
export const isPlaying = musicStore.isPlaying;
export const playbackProgress = musicStore.playbackProgress;
export const queue = musicStore.queue;
export const currentIndex = musicStore.currentIndex;
export const isBuffering = musicStore.isBuffering;
export const shuffle = musicStore.shuffle;
export const repeat = musicStore.repeat;
export const outputDevice = musicStore.outputDevice;
export const outputDevices = musicStore.outputDevices;
