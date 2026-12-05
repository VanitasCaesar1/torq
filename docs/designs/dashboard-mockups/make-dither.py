# Builds the quiet-screen dither: one non-repeating 1280 x 80 css px strip (2 px cells), transparent,
# sparse accent dots that thicken toward the bottom and fade at the ends. At most 30% coverage.
import math
from PIL import Image
BAYER=[[0,32,8,40,2,34,10,42],[48,16,56,24,50,18,58,26],[12,44,4,36,14,46,6,38],[60,28,52,20,62,30,54,22],[3,35,11,43,1,33,9,41],[51,19,59,27,49,17,57,25],[15,47,7,39,13,45,5,37],[63,31,55,23,61,29,53,21]]
def hexrgb(h): return tuple(int(h[i:i+2],16) for i in (1,3,5))
W,H=640,40
def make(path,strong,soft,density):
    s=hexrgb(strong); f=hexrgb(soft)
    im=Image.new('RGBA',(W,H),(0,0,0,0)); px=im.load(); on=0
    for y in range(H):
        for x in range(W):
            t=y/(H-1)
            edge=min(1,min(x,W-1-x)/120)
            wave=0.12*math.sin(2*math.pi*x/W*3+0.6)+0.06*math.sin(2*math.pi*x/W*9+t*3)
            cov=max(0,min(0.28,(0.28*(t**1.6)+wave*0.1*t)*edge))*density
            thr=(BAYER[y%8][x%8]+0.5)/64
            if cov>thr:
                px[x,y]=(s if (x*7+y*3)%5<3 else f)+(255,); on+=1
    print(path,'coverage %.1f%%'%(100*on/(W*H)))
    im.save(path,optimize=True)
make('assets/dither-light.png','#1d5cff','#b9ccff',1.0)
make('assets/dither-dark.png','#5b8cff','#2c4276',0.5)
