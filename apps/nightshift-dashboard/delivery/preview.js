// pause() alone leaves the old MP4 Range request buffering in the background.
function release(video) {
  video.pause();
  video.hidden = true;
  video.controls = false;
  video.removeAttribute("src");
  video.load();
}

// Keep a small frame, not a live decoder or a full-size image per tile.
// Drawing a cross-origin video is allowed; never read/export the canvas.
function snapshot(tile) {
  const video = tile.querySelector("video");
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) return;
  const canvas = tile.querySelector("canvas");
  const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  canvas.hidden = false;
  canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
}

export function wirePreviews(tiles, Observer = globalThis.IntersectionObserver) {
  const visible = new Set();
  const attempted = new Set();
  let cover = null;
  let player = null;

  function nextCover() {
    if (cover || (player && !player.video.paused && !player.video.ended)) return;
    const tile = [...visible].find(t => !attempted.has(t));
    if (!tile) return;
    const video = tile.querySelector("video");
    const events = new AbortController();
    const timeout = setTimeout(finish, 8000);
    function cancel() {
      clearTimeout(timeout);
      events.abort();
      cover = null;
      release(video);
    }
    function finish() {
      attempted.add(tile);
      try { snapshot(tile); } catch { /* An unavailable cover must not block play. */ }
      cancel();
      nextCover();
    }
    cover = {tile, cancel};
    for (const event of ["loadeddata", "error"]) {
      video.addEventListener(event, finish, { signal: events.signal });
    }
    video.preload = "metadata";
    video.muted = true;
    video.src = video.dataset.src + "#t=0.1";
  }

  // No observer (or explicit data saving): click-to-play, never preload all.
  const observer = Observer && !globalThis.navigator?.connection?.saveData ? new Observer(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) visible.add(entry.target);
      else visible.delete(entry.target);
    }
    if (cover && !visible.has(cover.tile)) cover.cancel();
    nextCover();
  }) : null;

  for (const tile of tiles) {
    const video = tile.querySelector("video");
    const play = tile.querySelector(".play");
    const badge = tile.querySelector(".index");
    let resumeAt = 0;
    observer?.observe(tile);
    function reset() {
      resumeAt = video.ended || video.error ? 0 : video.currentTime;
      try { snapshot(tile); } catch { /* Keep the existing cover. */ }
      release(video);
      play.hidden = badge.hidden = false;
      player = null;
    }
    function fail() {
      if (player?.video !== video) return;
      reset();
      play.title = "加载失败，点击重试";
      play.classList.add("retry");
      nextCover();
    }
    video.addEventListener("error", fail);
    video.addEventListener("play", () => {
      if (player?.video === video) cover?.cancel();
    });
    for (const event of ["pause", "ended"]) {
      video.addEventListener(event, () => {
        if (player?.video === video) nextCover();
      });
    }
    play.addEventListener("click", () => {
      cover?.cancel();
      player?.reset();
      attempted.add(tile);
      const current = {video, reset};
      player = current;
      play.classList.remove("retry");
      play.removeAttribute("title");
      play.hidden = badge.hidden = true;
      video.hidden = false;
      video.controls = true;
      video.muted = false;
      video.preload = "auto";
      video.src = video.dataset.src;
      if (resumeAt > 0) video.currentTime = resumeAt;
      video.play().catch(error => {
        if (player === current && error.name !== "AbortError") fail();
      });
    });
  }
}
