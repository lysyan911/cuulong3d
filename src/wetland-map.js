// Trà Sư footprint and canopy from cached data. Local x=east, z=south; scene heights in metres.
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
export const hash=(x,z,k=0)=>{let n=Math.imul(x,374761393)^Math.imul(z,668265263)^Math.imul(k,144269);n=Math.imul(n^(n>>>13),1274126177);return ((n^(n>>>16))>>>0)/4294967296;};

export function nearestPath(x,z,paths) {
  let bestD2=Infinity,bestX=0,bestZ=0,bestW=0;
  for(let pi=0;pi<paths.length;pi++) {
    const path=paths[pi],pts=path.points;
    let box=path._box;
    if(!box && pts.length) {
      let x0=Infinity,z0=Infinity,x1=-Infinity,z1=-Infinity;
      for(let i=0;i<pts.length;i++){const q=pts[i];if(q[0]<x0)x0=q[0];if(q[0]>x1)x1=q[0];if(q[1]<z0)z0=q[1];if(q[1]>z1)z1=q[1];}
      box=path._box=[x0,z0,x1,z1];
    }
    if(box && bestD2<Infinity) {
      const bx=x<box[0]?box[0]-x:x>box[2]?x-box[2]:0;
      const bz=z<box[1]?box[1]-z:z>box[3]?z-box[3]:0;
      if(bx*bx+bz*bz>=bestD2)continue;
    }
    for(let i=1;i<pts.length;i++) {
      const a=pts[i-1],b=pts[i],dx=b[0]-a[0],dz=b[1]-a[1];
      const len2=dx*dx+dz*dz;
      let t=len2>0?((x-a[0])*dx+(z-a[1])*dz)/len2:0;
      if(t<0)t=0;else if(t>1)t=1;
      const px=a[0]+dx*t,pz=a[1]+dz*t,ex=x-px,ez=z-pz,d2=ex*ex+ez*ez;
      if(d2<bestD2){bestD2=d2;bestX=px;bestZ=pz;bestW=path.width;}
    }
  }
  return {distance:Math.sqrt(bestD2),x:bestX,z:bestZ,width:bestW};
}
export function pathPoint(points,t) {
  t=clamp(t,0,.999999)*(points.length-1);
  const i=Math.floor(t),f=t-i,a=points[i],b=points[i+1];
  return {x:a[0]+(b[0]-a[0])*f,z:a[1]+(b[1]-a[1])*f,angle:Math.atan2(b[0]-a[0],b[1]-a[1])};
}

export class WetlandMap {
  constructor(data,pixels,ex=3) {
    this.data=data;this.pixels=pixels;this.centre=data.centre;this.level=data.water_m*ex;this.ex=ex;
    this.cx=data.centre[0];this.cz=data.centre[1];
    [this.l,this.t,this.r,this.b]=data.bounds;
    this.invRes=1/data.res;this.cols=data.cols;this.rows=data.rows;
  }
  static async load(url,ex) {
    const r=await fetch(url+'trasu.json');
    if(!r.ok)return null;
    const data=await r.json(),response=await fetch(url+'trasu-cover.bin.z');
    if(!response.ok)throw new Error('Trà Sư cover unavailable');
    const pixels=new Uint8Array(await new Response(response.body.pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
    if(pixels.length!==data.cols*data.rows*3)throw new Error('Invalid Trà Sư cover');
    return new WetlandMap(data,pixels,ex);
  }
  local(x,north) {return [x-this.cx,-north-this.cz];}
  sampleLocal(x,z,channel=0) {
    if(x<this.l||x>this.r||z<this.t||z>this.b)return 0;
    const c=(x-this.l)*this.invRes-.5,row=(z-this.t)*this.invRes-.5;
    const j=Math.floor(c),i=Math.floor(row),u=c-j,v=row-i;
    const cols=this.cols,rows=this.rows,px=this.pixels;
    const j0=j<0?0:j>=cols?cols-1:j,j1=j+1<0?0:j+1>=cols?cols-1:j+1;
    const i0=(i<0?0:i>=rows?rows-1:i)*cols,i1=(i+1<0?0:i+1>=rows?rows-1:i+1)*cols;
    const a=px[(i0+j0)*3+channel],b=px[(i0+j1)*3+channel],c0=px[(i1+j0)*3+channel],d=px[(i1+j1)*3+channel];
    return ((a*(1-u)+b*u)*(1-v)+(c0*(1-u)+d*u)*v)*(1/255);
  }
  floodAt(x,north) {
    const lx=x-this.cx,lz=-north-this.cz;
    if(lx<this.l||lx>this.r||lz<this.t||lz>this.b)return 0;
    return this.sampleLocal(lx,lz,0);
  }
  sceneHeight(x,north,previous) {
    const lx=x-this.cx,lz=-north-this.cz;
    if(lx<this.l||lx>this.r||lz<this.t||lz>this.b)return previous;
    const f=this.sampleLocal(lx,lz,0);
    return f===0?previous:previous*(1-f)+(this.level-.24)*f;
  }
  async generateTreesAsync(spacing=11) {
    const trees=[],[l,t,r,b]=this.data.bounds,bins=new Map(),step=28;
    const occupied=(x,z,gap)=>{
      const cx0=Math.floor(x*0.25),cz0=Math.floor(z*0.25);
      for(let j=cz0-1;j<=cz0+1;j++)for(let i=cx0-1;i<=cx0+1;i++) {
        const arr=bins.get((i+8192)*16384+(j+8192));
        if(!arr)continue;
        for(let m=0;m<arr.length;m++){
          const p=arr[m],mg=gap>p.gap?gap:p.gap,dx=p.x-x,dz=p.z-z;
          if(dx*dx+dz*dz<mg*mg)return true;
        }
      }
      return false;
    };
    const boardwalk=[{points:this.data.boardwalk,width:2.2}];
    const clear=this.data.clearings||[];
    let sliceT=performance.now();
    // Random parent groves, offspring at radial offsets, and variable spacing. No tree lattice.
    for(let z=Math.floor(t/step)-1;z*step<b+step;z++){
      for(let x=Math.floor(l/step)-1;x*step<r+step;x++) {
        const cx=(x+hash(x,z,31))*step,cz=(z+hash(x,z,32))*step;
        const patch=hash(Math.floor(cx/85),Math.floor(cz/85),17);
        const n=Math.round((12+hash(x,z,33)*22)*(patch<.12?.28:1)*(11/spacing)**2);
        for(let k=0;k<n;k++) {
          const a=hash(x,z,40+k*7)*Math.PI*2,rad=Math.sqrt(hash(x,z,41+k*7))*23;
          const px=cx+Math.cos(a)*rad,pz=cz+Math.sin(a)*rad;
          if(this.sampleLocal(px,pz)<.98 || this.sampleLocal(px,pz,1)<.34)continue;
          const path=nearestPath(px,pz,this.data.channels),edge=path.distance-path.width*.5;
          if(edge<1.8 || nearestPath(px,pz,boardwalk).distance<2.2)continue;
          let inClear=false;
          for(let ci=0;ci<clear.length;ci++){const c=clear[ci],dx=px-c[0],dz=pz-c[1];if(dx*dx+dz*dz<c[2]*c[2]){inClear=true;break;}}
          if(inClear)continue;   // (visitor buildings and decks)
          const riparian=edge<24;
          if(!riparian && hash(x,z,42+k*7)>.76)continue;
          const young=hash(x,z,43+k*7)<.25,gap=young?2.35:3.5;
          if(occupied(px,pz,gap))continue;
          const form=young?0:riparian?(hash(x,z,44+k*7)<.55?3:2):1+Math.floor(hash(x,z,44+k*7)*5);
          const p={x:px,z:pz,gap,form,variant:riparian?1:0,scale:.82+hash(x,z,45+k*7)*.36,
            phase:hash(x,z,46+k*7),tint:.86+hash(x,z,47+k*7)*.25,edge,
            angle:riparian?Math.atan2(-(path.z-pz),path.x-px)+(hash(x,z,48+k*7)-.5)*.45:hash(x,z,48+k*7)*Math.PI*2};
          const key=(Math.floor(px*0.25)+8192)*16384+(Math.floor(pz*0.25)+8192);
          let arr=bins.get(key);if(!arr){arr=[];bins.set(key,arr);}arr.push(p);trees.push(p);
        }
      }
      if(performance.now()-sliceT>6){await new Promise(res=>setTimeout(res,0));sliceT=performance.now();}
    }
    return trees;
  }
  generateTrees(spacing=11) {
    const trees=[],[l,t,r,b]=this.data.bounds,bins=new Map(),step=28;
    const occupied=(x,z,gap)=>{
      for(let j=Math.floor(z/4)-1;j<=Math.floor(z/4)+1;j++)for(let i=Math.floor(x/4)-1;i<=Math.floor(x/4)+1;i++)
        for(const p of bins.get(`${i},${j}`)||[])if(Math.hypot(p.x-x,p.z-z)<Math.max(gap,p.gap))return true;
      return false;
    };
    const boardwalk=[{points:this.data.boardwalk,width:2.2}];
    const clear=this.data.clearings||[];
    // Random parent groves, offspring at radial offsets, and variable spacing. No tree lattice.
    for(let z=Math.floor(t/step)-1;z*step<b+step;z++)for(let x=Math.floor(l/step)-1;x*step<r+step;x++) {
      const cx=(x+hash(x,z,31))*step,cz=(z+hash(x,z,32))*step;
      const patch=hash(Math.floor(cx/85),Math.floor(cz/85),17);
      const n=Math.round((12+hash(x,z,33)*22)*(patch<.12?.28:1)*(11/spacing)**2);
      for(let k=0;k<n;k++) {
        const a=hash(x,z,40+k*7)*Math.PI*2,rad=Math.sqrt(hash(x,z,41+k*7))*23;
        const px=cx+Math.cos(a)*rad,pz=cz+Math.sin(a)*rad;
        if(this.sampleLocal(px,pz)<.98 || this.sampleLocal(px,pz,1)<.34)continue;
        const path=nearestPath(px,pz,this.data.channels),edge=path.distance-path.width*.5;
        if(edge<1.8 || nearestPath(px,pz,boardwalk).distance<2.2)continue;
        if(clear.some(c=>Math.hypot(px-c[0],pz-c[1])<c[2]))continue;   // (visitor buildings and decks)
        const riparian=edge<24;
        if(!riparian && hash(x,z,42+k*7)>.76)continue;
        const young=hash(x,z,43+k*7)<.25,gap=young?2.35:3.5;
        if(occupied(px,pz,gap))continue;
        const form=young?0:riparian?(hash(x,z,44+k*7)<.55?3:2):1+Math.floor(hash(x,z,44+k*7)*5);
        const p={x:px,z:pz,gap,form,variant:riparian?1:0,scale:.82+hash(x,z,45+k*7)*.36,
          phase:hash(x,z,46+k*7),tint:.86+hash(x,z,47+k*7)*.25,edge,
          angle:riparian?Math.atan2(-(path.z-pz),path.x-px)+(hash(x,z,48+k*7)-.5)*.45:hash(x,z,48+k*7)*Math.PI*2};
        const key=`${Math.floor(px/4)},${Math.floor(pz/4)}`;if(!bins.has(key))bins.set(key,[]);bins.get(key).push(p);trees.push(p);
      }
    }
    return trees;
  }
}
