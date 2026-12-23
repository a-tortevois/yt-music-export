Regarding the implementation, I have a few questions:

1. In `itunesService.js` and `spotifyService.js`: why override `getDurationDelta` and `downloadCoverFromUrl`? In my view, this is unnecessary.

2. In `youtubeDownloadService.js`: why override `secToReadableString`?

3. In `spotifyService.js`, we don't have an `isSpotifyUrl` function, whereas we have `isAppleMusicUrl` in `itunesService.js` and `isYoutubeUrl` in `youtubeDownloadService.js`.
   Would a light refactor be useful, so that Spotify can be identified directly in an `if` inside `parseUrlInput`?

4. `createNetworkError` doesn't belong in `itunesService`.
   A `networkHelper` would be more appropriate.
   Can we use it in the other `*Service` files?

5. When there is no match on iTunes, I'd like a mode that retrieves the audio in AIFF to avoid any loss of quality, with the metadata backed up to a text file. In case of no

6. When we get `[WARN] Post-download ffprobe duration mismatch (-7.4s vs. iTunes entry [!])`,
   can we offer to double-check and run `ItunesService:searchForItem` again?

_Note: the last sentence of point 5 is cut off in your original ("en cas de non…"). If you send me the rest, I'll translate it._
