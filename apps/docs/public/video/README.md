# Hero clip

`car-lines.*` is the line-drawn sports car behind the landing page headline. It follows the NitroUI docs site's line cheetah: a real clip traced into black lines on white, slowed down, then tinted in the page's colours by `components/site/tinted-video.tsx`.

| File                    | What it is                                        |
| ----------------------- | ------------------------------------------------- |
| `car-lines.av1.mp4`     | The loop in AV1, for browsers that play it        |
| `car-lines.mp4`         | The same loop in H.264, for the rest              |
| `car-lines-poster.avif` | The first frame at half width, shown until it loads |

## Source

[Classic red sports car](https://mixkit.co/free-stock-video/classic-red-sports-car-5017/), Mixkit clip 5017, 4K. It is under the [Mixkit Stock Video Free License](https://mixkit.co/license/), which allows commercial use without credit. We credit it anyway.

## Recipe

Made with ffmpeg 8 (libsvtav1 and libx264) from the 2160p download, saved as `src.mp4`:

```sh
# 3.9 s of the source. The crop follows the car (the camera's own tracking drifts),
# so the car ends where it started and the loop seam doesn't show two cars.
CROP="crop=1600:727:'1612-73*t':'800-22*t',scale=1836:834:flags=lanczos"
# Grey, denoise, soften, trace edges, flip to black on white, thicken, smooth, then snap
# the soft grey to clean ink lines.
LINES="format=gray,hqdn3d=5:4:8:8,gblur=sigma=2.0,edgedetect=low=0.035:high=0.09,negate,erosion,gblur=sigma=0.9,curves=all='0/0 0.72/0.1 0.9/1 1/1'"

# Every source frame (29.97 fps) played at 24 fps: 0.8x slow motion, no generated frames.
ffmpeg -ss 3.2 -t 3.9 -i src.mp4 -an -vf "$CROP,setpts=PTS*30000/1001/24,fps=24,$LINES" -c:v ffv1 lines.mkv

# Cross-fade the last 0.4 s into the first 0.4 s so it loops: 4.5 s in all.
D=$(ffprobe -v error -show_entries format=duration -of csv=p=0 lines.mkv); X=0.4
ffmpeg -i lines.mkv -filter_complex "[0]split[a][b];[a]trim=start=$X,setpts=PTS-STARTPTS[main];[b]trim=end=$X,setpts=PTS-STARTPTS[head];[main][head]xfade=transition=fade:duration=$X:offset=$(python3 -c "print(round($D-2*$X,3))")" -c:v ffv1 loop.mkv

ffmpeg -i loop.mkv -c:v libsvtav1 -preset 5 -crf 54 -pix_fmt yuv420p -g 240 -movflags +faststart car-lines.av1.mp4
ffmpeg -i loop.mkv -c:v libx264 -preset slow -crf 34 -pix_fmt yuv420p -profile:v high -movflags +faststart car-lines.mp4
ffmpeg -i loop.mkv -frames:v 1 -vf scale=918:-1 -c:v libsvtav1 -crf 40 -pix_fmt yuv420p -f avif car-lines-poster.avif
```

The pan in `CROP` was set by overlaying the first frame on the frame it cross-fades with and moving the crop until the wheels lined up. If you change the start or length, measure it again.
