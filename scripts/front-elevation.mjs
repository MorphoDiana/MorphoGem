import {frontProjectionGuide} from './front-projection-guide.mjs';

// A one-piece perimeter has no separate corner placements in the BOM. In
// a level elevation its near/far corner pairs occupy just two columns.
// These are approximate drawing guides, never measurements for modeling.
export function enclosureElevation(source) {
  // A separately specified terrain base should not disable the elevation of
  // the one-piece structure above it. Never merge multiple structures.
  const buildings=source.parts?.length===1?source.parts:source.parts?.filter(p=>
    !/冰岩基座|冰晶底座|地形底座|\b(?:terrain|ice base)\b/i.test(p.name));
  if (buildings?.length!==1) return;
  const [part]=buildings;
  if (part.surfaceType==='organic') return;
  const text=[source.summary,part.name,part.description].filter(Boolean).join(' ');
  if (!/城堡|堡垒|要塞|城墙|围城|\b(?:castle|fortress|fortification|citadel)\b/i.test(text) ||
      !/四角|角堡|角楼|\bcorner (?:bastion|tower|turret)/i.test(text) ||
      !/大门|城门|门楼|双扇门|\bgate(?:house)?\b/i.test(text) ||
      !/中央.{0,6}塔|指挥塔|主塔|\b(?:(?:central|command|main) tower|keep)\b/i.test(text)) return;
  const layout=[];
  const add=(bounds,tone=3,shape='box')=>layout.push({shape,bounds,tone});
  const pair=(bounds,tone,shape)=>{
    const [x,y,r,b]=bounds;
    add(bounds,tone,shape);
    add([1-r,y,1-x,b],tone,shape);
  };
  // Only portions of the keep above the front wall remain visible.
  const mast=/天线|雷达|桅杆|卫星锅|\b(?:antenna|radar|mast|dish)\b/i.test(text);
  if (mast) {
    add([.49,0,.51,.18],2);
    if (/翼板|双翼|\b(?:wings|wing panels)\b/i.test(text)) {
      pair([.37,.045,.445,.14],2,'taper');
      pair([.438,.08,.46,.105],4);
    }
    add([.453,.055,.547,.14],3);
  }
  add([.36,.25,.64,.68],3,'taper');
  add([.385,.21,.615,.26],2);
  add([.37,mast ? .15 : 0,.63,.225],4);
  if (/两门|双联|双主炮|\b(?:twin|paired|two) (?:main |rail)?guns?\b/i.test(text)) {
    pair([.255,.32,.37,.62],3,'taper');
    pair([.265,.285,.36,.37],2);
    pair([.284,.295,.341,.36],1,'ellipse');
  }
  add([.07,.56,.93,.96],3);
  add([.09,.55,.91,.59],4);
  pair([.025,.515,.228,.96],3,'taper');
  pair([.02,.5,.23,.55],4);
  if (/炮塔|炮垒|角炮|\b(?:turrets?|cannons?)\b/i.test(text))
    pair([.058,.422,.192,.5],2,'taper');
  add([0,.94,1,1],4);
  add([.35,.52,.65,.965],4,'taper');
  add([.397,.625,.603,.965],2,'taper');
  add([.43,.674,.57,.965],1);
  return layout;
}

export const frontLayoutBrief=[
  'Supply frontLayout for the local elevation guide in the same worker_generate_views call.',
  'Use the artwork only for identity and the approved assembly for geometry. Sketch the object as a flat front silhouette with 6–32 filled shapes in painter order, far to near. Use box, ellipse or taper (narrower at top).',
  'bounds=[left,top,right,bottom] from 0 to 1 relative to the tight object bounds including all extremities. X right, Z up, y=0 at top. tone is an integer 1 dark to 5 light.',
  'At equal height use exactly the same y regardless of depth. Omit covered pieces. Do not stack the rear row above the near row. Only show a higher piece where it clears the foreground. Omit labels and shadows.',
].join(' ');

export function renderFrontElevation(source,layout,attempt=1) {
  // Start known enclosures with co-level corner pairs. A second camera
  // veto can use the worker's more detailed silhouette within the same job.
  const enclosure=enclosureElevation(source);
  return frontProjectionGuide(source,attempt===1 ? enclosure??layout : layout??enclosure);
}
