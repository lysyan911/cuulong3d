// Shared water, shore and rice cover. North-positive map coordinates, heights in scene metres.
// CPU masks are 20 m, aligned with the satellite group edges; no imagery key is involved.
const clamp = (x,a,b) => Math.min(Math.max(x,a),b);
// Rice field layout, shared with the terrain shader (shaders.js, same formulas): canal blocks of 760 x 1180 m in a
// frame turned by `angle` and gently warped (bunds are not ruler-straight); each block is cut into long strips
// 26-60 m wide, and the strips into 1-3 fields. Field planting stages are chosen in the shader.
export const FIELD = { angle:.18, block:[760,1180], bundHeight:.45, dykeHeight:.8 };
const f32=Math.fround, fr=(x)=>f32(x-Math.floor(x));
/** The terrain shader's hash12, in float32 so both pick the same layouts. */
export function hash12(x,y) {
  let a=fr(f32(x*0.1031)),b=fr(f32(y*0.1031)),c=a;
  const d=f32(f32(f32(a*f32(b+33.33))+f32(b*f32(c+33.33)))+f32(c*f32(a+33.33)));
  a=f32(a+d);b=f32(b+d);c=f32(c+d);
  return fr(f32(f32(a+b)*c));
}
const warpU=(v)=>22*Math.sin(v/410+1.3)+9*Math.sin(v/157), warpV=(u)=>18*Math.sin(u/530+.4)+7*Math.sin(u/190);
/** World (east, north) -> warped field frame. */
export function fieldWarped(x,y) {
  const c=Math.cos(FIELD.angle),s=Math.sin(FIELD.angle),u=x*c+y*s,v=-x*s+y*c;
  return [u+warpU(v),v+warpV(u)];
}
/** Warped field frame -> world (east, north). */
export function fieldWorld(uw,vw) {
  let u=uw,v=vw;
  for(let i=0;i<5;i++){u=uw-warpU(v);v=vw-warpV(u);}
  const c=Math.cos(FIELD.angle),s=Math.sin(FIELD.angle);
  return [u*c-v*s,u*s+v*c];
}
/** Strips and fields of canal block (I, J): cols = strips cut across u; n strips of sw m; parts fields of pl m. */
export function blockLayout(I,J) {
  const [BX,BY]=FIELD.block, h1=hash12(I,J), h2=hash12(I+17,J-5), h3=hash12(I-9,J+31);
  const cols=h1<.5, A=cols?BX:BY, B=cols?BY:BX;
  const n=Math.max(1,Math.floor(A/(26+34*h2)+.5)), parts=1+Math.floor(h3*3);
  return {cols,A,B,n,sw:A/n,parts,pl:B/parts};
}

/** CPU twin of shaders.js rice stage. Call only inside the rice mask. */
export function fieldStage(x,y) {
  return fieldPatch(x,y).stage;
}
export function fieldPatch(x,y) {
  const [u,v]=fieldWarped(x,y),I=Math.floor(u/760),J=Math.floor(v/1180);
  const a=u-I*760,b=v-J*1180,l=blockLayout(I,J);
  const across=l.cols?a:b,along=l.cols?b:a,k=Math.floor(across/l.sw),p=Math.floor(along/l.pl);
  const la=across-k*l.sw,lb=along-p*l.pl;
  const nx=f32(x/2600),ny=f32(y/2600),ix=Math.floor(nx),iy=Math.floor(ny),fx=fr(nx),fy=fr(ny);
  const sx=f32(f32(fx*fx)*f32(3-f32(2*fx))),sy=f32(f32(fy*fy)*f32(3-f32(2*fy)));
  const mix=(a,b,t)=>f32(f32(a*f32(1-t))+f32(b*t));
  const noise=mix(mix(hash12(ix,iy),hash12(ix+1,iy),sx),mix(hash12(ix,iy+1),hash12(ix+1,iy+1),sx),sy);
  const stage=fr(f32(f32(f32(hash12(I+41,J+41)*.55)+f32(hash12(I*13+k,J*13+p*7+3)*.3))+f32(noise*.7)));
  return {stage,edge:Math.min(la,l.sw-la,lb,l.pl-lb),blockEdge:Math.min(a,760-a,b,1180-b),id:[I,J,k,p]};
}

async function inflate(url) {
  const response=await fetch(url);
  if (!response.ok) throw new Error('Surface data unavailable');
  const stream=response.body.pipeThrough(new DecompressionStream('deflate'));
  return new Response(stream).arrayBuffer();
}

export class SurfaceMap {
  constructor(meta,groups,levels) {
    this.meta=meta;this.groups=groups;this.levels=levels;
    this.res=meta.surface.res_m;this.invRes=1/this.res;this.n=meta.surface.group_px;
    this.gxN=meta.groups[0];this.gyN=meta.groups[1];
    this.w=this.gxN*this.n;this.h=this.gyN*this.n;
    this.span=meta.group*meta.grid_res_m;
    this.halfW=meta.width_m*0.5;this.halfH=meta.height_m*0.5;
    this.invGridRes=1/meta.grid_res_m;this.cols=meta.cols;this.rows=meta.rows;
    this.bankH=meta.surface.bank_height_m;
    this.left=-this.halfW+meta.grid_res_m*0.5;
    this.top=this.halfH-meta.grid_res_m*0.5;
    this.rejectedHouses=0;
    this._lastWater=0;
  }
  static async load(meta,dataUrl) {
    const groups=[];
    await Promise.all(Array.from({length:meta.groups[1]},(_,gy)=>
      Promise.all(Array.from({length:meta.groups[0]},async(_,gx)=>{
        groups[gy] ||= [];
        const data=new Uint8Array(await inflate(`${dataUrl}surface/s_${gx}_${gy}.bin.z`));
        if(data.length!==meta.surface.group_px**2*3) throw new Error('Invalid surface grid');
        groups[gy][gx]=data;
      }))));
    const levels=new Uint16Array(await inflate(`${dataUrl}surface/water-levels.bin.z`));
    if(levels.length!==meta.rows*meta.cols) throw new Error('Invalid water levels');
    return new SurfaceMap(meta,groups,levels);
  }
  pixel(col,row,channel) {
    const n=this.n;
    if(col<0) col=0; else if(col>=this.w) col=this.w-1;
    if(row<0) row=0; else if(row>=this.h) row=this.h-1;
    const gx=(col/n)|0,gy=(row/n)|0;
    return this.groups[gy][gx][((row-gy*n)*n+(col-gx*n))*3+channel];
  }
  sample(x,y,channel) {
    const col=(x-this.left)*this.invRes-.5,row=(this.top-y)*this.invRes-.5;
    const j=Math.floor(col),i=Math.floor(row),u=col-j,v=row-i;
    const n=this.n;
    if(j>=0 && i>=0 && j<this.w-1 && i<this.h-1) {
      const gx=(j/n)|0,gy=(i/n)|0,lx=j-gx*n,ly=i-gy*n;
      if(lx<n-1 && ly<n-1) {
        const arr=this.groups[gy][gx],o00=(ly*n+lx)*3+channel,o01=o00+n*3;
        return (arr[o00]*(1-u)+arr[o00+3]*u)*(1-v)+(arr[o01]*(1-u)+arr[o01+3]*u)*v;
      }
    }
    const a=this.pixel(j,i,channel),b=this.pixel(j+1,i,channel),c=this.pixel(j,i+1,channel),d=this.pixel(j+1,i+1,channel);
    return (a*(1-u)+b*u)*(1-v)+(c*(1-u)+d*u)*v;
  }
  waterAt(x,y) { return this.sample(x,y,0)*(1/255); }
  cropAt(x,y) { return this.sample(x,y,1)*(1/255); }
  shoreAt(x,y) { return (this.sample(x,y,2)-128)*2; }
  waterHeight(x,y) {
    let col=Math.round((x+this.halfW)*this.invGridRes-.5);
    let row=Math.round((this.halfH-y)*this.invGridRes-.5);
    if(col<0) col=0; else if(col>=this.cols) col=this.cols-1;
    if(row<0) row=0; else if(row>=this.rows) row=this.rows-1;
    return this.levels[row*this.cols+col]*0.1*this.meta.vert_exag;
  }
  sceneHeight(x,y,raw) {
    const col=(x-this.left)*this.invRes-.5,row=(this.top-y)*this.invRes-.5;
    const j=Math.floor(col),i=Math.floor(row),u=col-j,v=row-i;
    const u1=1-u,v1=1-v,n=this.n;
    let w255,s255;
    if(j>=0 && i>=0 && j<this.w-1 && i<this.h-1) {
      const gx=(j/n)|0,gy=(i/n)|0,lx=j-gx*n,ly=i-gy*n;
      if(lx<n-1 && ly<n-1) {
        const arr=this.groups[gy][gx],o00=(ly*n+lx)*3,o01=o00+n*3;
        w255=(arr[o00]*u1+arr[o00+3]*u)*v1+(arr[o01]*u1+arr[o01+3]*u)*v;
        this._lastWater=w255*(1/255);
        if(w255>=127.5) return this.waterHeight(x,y);
        s255=(arr[o00+2]*u1+arr[o00+5]*u)*v1+(arr[o01+2]*u1+arr[o01+5]*u)*v;
      } else {
        w255=(this.pixel(j,i,0)*u1+this.pixel(j+1,i,0)*u)*v1+(this.pixel(j,i+1,0)*u1+this.pixel(j+1,i+1,0)*u)*v;
        this._lastWater=w255*(1/255);
        if(w255>=127.5) return this.waterHeight(x,y);
        s255=(this.pixel(j,i,2)*u1+this.pixel(j+1,i,2)*u)*v1+(this.pixel(j,i+1,2)*u1+this.pixel(j+1,i+1,2)*u)*v;
      }
    } else {
      w255=(this.pixel(j,i,0)*u1+this.pixel(j+1,i,0)*u)*v1+(this.pixel(j,i+1,0)*u1+this.pixel(j+1,i+1,0)*u)*v;
      this._lastWater=w255*(1/255);
      if(w255>=127.5) return this.waterHeight(x,y);
      s255=(this.pixel(j,i,2)*u1+this.pixel(j+1,i,2)*u)*v1+(this.pixel(j,i+1,2)*u1+this.pixel(j+1,i+1,2)*u)*v;
    }
    const ex=this.meta.vert_exag;
    // Floodplain land sits above water. A narrow, higher crest gives the riverbank relief.
    const delta=raw<7 ? (raw>1.05 ? raw : 1.05)*ex : raw*ex;
    const distance=(s255-128)*2;
    if(distance>150 || distance<0) return delta;
    const level=this.waterHeight(x,y);
    const bank=(this.bankH+.28*Math.exp(-distance*(1/22)))*ex;
    const fade=distance<=60 ? 1 : 1-(distance-60)*(1/90);
    const raised=level+bank*fade;
    return delta>raised ? delta : raised;
  }
  allowsHouse(x,y,width,depth,angle,style) {
    const c=Math.cos(angle),s=Math.sin(angle);
    const hw=0.44*width,hd=0.44*depth;
    const chd=c*hd,shd=s*hd,chw=c*hw,shw=s*hw;
    const s0=this.waterAt(x,y);
    const stilt=style===4 || style===5;
    if(!stilt && s0>=.5) return false;
    let wet=s0>=.55 ? 1 : 0;
    if(this.waterAt(x-chd+shw,y-shd-chw)>=.55) wet++;
    if(this.waterAt(x+chd+shw,y+shd-chw)>=.55) wet++;
    if(this.waterAt(x-chd-shw,y-shd+chw)>=.55) wet++;
    if(this.waterAt(x+chd-shw,y+shd+chw)>=.55) wet++;
    // Riverside stilts may overhang a mixed bank; none survive in the open river.
    if(stilt) return wet<5 && this.shoreAt(x,y)>-18;
    return wet<3;
  }
}
