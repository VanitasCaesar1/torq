# Hero clip

`car-lines.*` is the line-drawn sports car behind the landing page headline. It follows the NitroUI docs site's line cheetah: a real clip traced into black lines on white, slowed down, then tinted in the page's colours by `components/site/tinted-video.tsx`.

| File                    | What it is                                        |
| ----------------------- | ------------------------------------------------- |
| `car-lines.av1.mp4`     | The loop in AV1, for browsers that play it        |
| `car-lines.mp4`         | The same loop in H.264, for the rest              |
| `car-lines-poster.avif` | The first frame, shown until the clip loads         |

## Source

[Classic red sports car](https://mixkit.co/free-stock-video/classic-red-sports-car-5017/), Mixkit clip 5017, 4K. It is under the [Mixkit Stock Video Free License](https://mixkit.co/license/), which allows commercial use without credit. We credit it anyway.

## Recipe

Made with ffmpeg 8 (libsvtav1 and libx264), `scripts/car-loop.py` and `scripts/car-lines.py` (Python with `opencv-python-headless` and `numpy`) from the 2160p download, saved as `src.mp4`:

```sh
# Hold the car still. The camera falls back and climbs as the car drives, so the car shrinks and
# drifts in the source. This finds both wheel centres in every frame and maps each frame so they
# land on the same two points, which keeps the car the same size and in the same place.
# It writes source frames 93 to 189, cropped to 2304x1046.
python3 scripts/car-loop.py frames src.mp4 rgb

# Trace ink lines (XDoG), drop specks, and keep only the car (found by its red paint)
# and the road under it, so the trees behind leave no noise.
python3 scripts/car-lines.py rgb lines

# Join frames 101 to 189 into a loop. Frame 190 lines up with frame 101 (same size, place and
# wheel spokes), so 189 leads straight into 101. The last 8 frames blend into the 8 before 101
# with each side's ink at full strength by the middle, so no line fades at the seam.
python3 scripts/car-loop.py join lines loop

# Every source frame (29.97 fps) played at 24 fps: 0.8x slow motion, no generated frames. 3.7 s.
ffmpeg -framerate 24 -i loop/%03d.png -c:v ffv1 -pix_fmt gray loop.mkv

ffmpeg -i loop.mkv -c:v libsvtav1 -preset 4 -crf 38 -pix_fmt yuv420p -g 240 -movflags +faststart car-lines.av1.mp4
ffmpeg -i loop.mkv -c:v libx264 -preset slow -crf 25 -tune animation -pix_fmt yuv420p -profile:v high -movflags +faststart car-lines.mp4
ffmpeg -i loop.mkv -frames:v 1 -c:v libsvtav1 -crf 30 -pix_fmt yuv420p -f avif car-lines-poster.avif
```

The loop's frames, the blend length and where the wheels sit in the output are constants at the top of
`car-loop.py`. Frame 190 was picked as the frame whose stabilised car and wheel spokes differ least from frame
101's, among ends that leave a loop of at least 3.25 s and come before a tree trunk passes in front of the car.
If you change the frames, check the seam again: look at the joined frames either side of it.
