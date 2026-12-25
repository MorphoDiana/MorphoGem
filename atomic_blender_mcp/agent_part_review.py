"""Link registered image differences to visible FBX mesh names, independently of albedo.

A reference line without a nearby hard surface break is a *question*, not a
geometry score: it can be a painted marking or a lighting boundary. Never fit
held-out or perspective reference images to an orthographic camera here.
"""
import json
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw

if __package__ in (None, ''):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from atomic_blender_mcp.strict_structure_scorer import _load_rgba_and_gray


def breaks(ids, normal, depth):
    result = np.zeros(ids.shape, dtype=bool)
    for axis in (0, 1):
        a, b = (slice(1, None), slice(None, -1))
        if axis == 1:
            a, b = (np.s_[:, 1:], np.s_[:, :-1])
        # Adjacent depth on a slope can change without a physical step.
        slope = np.maximum(.1, np.minimum(normal[a][..., 2], normal[b][..., 2]))
        different = ((ids[a] != ids[b]) | ((normal[a]*normal[b]).sum(axis=-1) < .94) |
                     (np.abs(depth[a]-depth[b])*slope > 1.5))
        result[a] |= different
        result[b] |= different
    return result & (ids != 0)


def analyze(data, ref, render, stage, view):
    ids, normal, depth = data['ids'], data['normals'], data['depth']
    edges = breaks(ids, normal, depth)
    light = np.array([-.42,.55,.72],np.float32)
    gray = np.clip(75+155*np.maximum(0, normal @ light), 0, 255).astype(np.uint8)
    clay = np.repeat(gray[..., None],3,axis=2)
    clay[edges] = (63,71,87)
    clay[ids == 0] = (236,238,244)
    if ref is None or render is None:
        return [], (None, clay, None, None)
    a,b = [_load_rgba_and_gray(file,ids.shape[::-1],normalize_bbox=True) for file in (ref,render)]
    common = a[1] & b[1] & (ids > 0)
    interior = cv2.erode(common.astype('uint8'),np.ones((7,7),'uint8')).astype(bool)
    contours = cv2.Canny(cv2.GaussianBlur(a[0],(5,5),1),40,95).astype(bool) & interior
    supported = cv2.dilate(edges.astype('uint8'),np.ones((5,5),'uint8')) > 0
    inspect = contours & ~supported
    delta = None
    overlay = b[2].copy()
    if stage == 'coloring':
        lab = [cv2.cvtColor(im[2].astype('float32')/255,cv2.COLOR_RGB2LAB) for im in (a,b)]
        delta = np.linalg.norm(lab[0]-lab[1],axis=-1)
        overlay[interior & (delta>=12)] = [255,71,112]
    overlay[cv2.dilate(inspect.astype('uint8'),np.ones((2,2),'uint8'))>0] = [0,215,255]
    rows = []
    for idx in np.unique(ids):
        if idx == 0:
            continue
        visible = ids == idx
        pixels = visible & interior
        area = int(pixels.sum())
        if area < 64:
            continue
        available = int((visible & contours).sum())
        count = int((visible & inspect).sum())
        # Report evidence separately; never combine these into the stage score.
        x,y,w,h = cv2.boundingRect(visible.astype('uint8'))
        entry = dict(id=int(idx),view=view,bbox=[x,y,x+w,y+h],interior_px=area,
                     edge_px=available,review_edge_px=count,
                     review_edge_pct=round(100*count/available,1) if available>=24 else None)
        if delta is not None:
            entry.update(delta_e_p90=round(float(np.percentile(delta[pixels],90)),1),
                         color_outlier_pct=round(float((delta[pixels]>=12).mean()*100),1))
        rows.append(entry)
    return rows, (a[2],clay,b[2],overlay)


def board(rows, frames, out):
    width, height = 218, 256
    image = Image.new('RGB',(width*4,height*len(rows)+38),'#101826')
    draw = ImageDraw.Draw(image)
    draw.text((8,8),'Reference  |  FBX surface breaks (no texture)  |  Render  |  Cyan: inspect depth; pink: color difference (unlit only)',fill='white')
    for i, row in enumerate(rows):
        y = i*height+38
        text = f"{row['name']} / {row['view']}   inspect edges: {row['review_edge_px']}/{row['edge_px']}"
        if 'color_outlier_pct' in row:
            text += f"   dE>=12: {row['color_outlier_pct']}%"
        draw.text((8,y),text.encode('ascii','replace').decode(),fill='white')
        x1,y1,x2,y2 = row['bbox']
        size = frames[row['view']][1].shape[0]
        margin = round(18 * size / 512)
        side = min(size,max(round(56 * size / 512),x2-x1+margin,y2-y1+margin))
        left,top = [min(size-side,max(0,(a+b-side)//2)) for a,b in [(x1,x2),(y1,y2)]]
        for col, arr in enumerate(frames[row['view']]):
            crop = Image.fromarray(arr[top:top+side,left:left+side])
            image.paste(crop.resize((width-4,width-4),Image.Resampling.LANCZOS),(col*width+2,y+24))
    image.save(out)


def review(folder, stage):
    geo = folder/'geometry'
    parts = json.loads((geo/'parts.json').read_text(encoding='utf8'))
    refs = json.loads((folder/'refs.json').read_text(encoding='utf8'))
    frames, rows = {}, []
    for file in sorted(geo.glob('*.npz')):
        view = file.stem
        render = folder/f'render_{view}.png'
        ref = refs.get(view) if view != 'iso' else None
        with np.load(file,allow_pickle=False) as data:
            stats, frame = analyze(data,ref if ref and Path(ref).is_file() else None,
                                   render if render.is_file() else None,stage,view)
        frames[view] = frame
        Image.fromarray(frame[1]).save(geo/f'{view}.png')
        for item in stats:
            item['name'] = parts[item['id']-1]['name']
            rows.append(item)
    # Give each component one slot before repeating a prominent surface.
    by_edges = sorted(rows,key=lambda x: x['review_edge_px']/(x['edge_px']+50),reverse=True)
    by_color = sorted(rows,key=lambda x: x.get('color_outlier_pct',0)*min(1,x['interior_px']/300),reverse=True)
    selected = {}
    for pair in zip(by_edges,by_color if stage=='coloring' else by_edges):
        for item in pair:
            selected.setdefault(item['id'],item)
    focus = list(selected.values())
    boards = []
    for i in range(0,min(len(focus),48),8):
        name = f'part_review_{i//8+1}.png'
        board(focus[i:i+8],frames,folder/name)
        boards.append(name)
    result = dict(parts=parts,views=rows,focus=focus,boards=boards,
                  note='Cyan: reference edges without nearby surface breaks, possibly paint. Pink: unlit Delta E76 >=12. Inspect manually; no automatic geometry verdict.')
    (folder/'part_review.json').write_text(json.dumps(result,indent=2,ensure_ascii=False,allow_nan=False),encoding='utf8')
    return result


if __name__ == '__main__':
    review(Path(sys.argv[1]),sys.argv[2])
