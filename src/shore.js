// Split shoreline triangles into a raised land top, flat water top and exposed bank faces.
// Sharing every edge intersection keeps the mesh watertight within a terrain tile.
export function splitShore(...args) { const g=splitShoreSteps(...args); let r; while(!(r=g.next()).done); return r.value; }
// (Claude Code) the same, in steps: terrain.js spreads the detailed tiles over a few frames
export function* splitShoreSteps(position,normal,uv,index,confidence,surfaceCount,waterHeight,bankHeight) {
  const extraP=[],extraN=[],extraUV=[],surface=[],banks=[],edges=new Map();
  const originalCount=position.length/3;
  const cut=(a,b)=>{
    const key=a<b?a*1048576+b:b*1048576+a;
    let pair=edges.get(key);
    if(pair!==undefined)return pair;
    const t=(.5-confidence[a])/(confidence[b]-confidence[a]);
    const a3=a*3,b3=b*3,a2=a*2,b2=b*2;
    const x=position[a3]+(position[b3]-position[a3])*t;
    const z=position[a3+2]+(position[b3+2]-position[a3+2])*t;
    const u=uv[a2]+(uv[b2]-uv[a2])*t,v=uv[a2+1]+(uv[b2+1]-uv[a2+1])*t;
    const wet=originalCount+extraP.length/3,dry=wet+1;
    extraP.push(x,waterHeight(x,-z),z,x,bankHeight(x,-z),z);
    extraN.push(0,1,0,0,1,0);extraUV.push(u,v,u,v);
    // pack dry|wet as wet (dry is always wet+1)
    edges.set(key,wet);return wet;
  };
  const addTri=(out,a,b,c)=>{
    let px,py,pz,qx,qy,qz,rx,ry,rz;
    if(a<originalCount){const o=a*3;px=position[o];py=position[o+1];pz=position[o+2];}
    else{const o=(a-originalCount)*3;px=extraP[o];py=extraP[o+1];pz=extraP[o+2];}
    if(b<originalCount){const o=b*3;qx=position[o];qy=position[o+1];qz=position[o+2];}
    else{const o=(b-originalCount)*3;qx=extraP[o];qy=extraP[o+1];qz=extraP[o+2];}
    if(c<originalCount){const o=c*3;rx=position[o];ry=position[o+1];rz=position[o+2];}
    else{const o=(c-originalCount)*3;rx=extraP[o];ry=extraP[o+1];rz=extraP[o+2];}
    const ux=qx-px,uy=qy-py,uz=qz-pz,vx=rx-px,vy=ry-py,vz=rz-pz;
    const cx=uy*vz-uz*vy,cy=uz*vx-ux*vz,cz=ux*vy-uy*vx;
    if(cx*cx+cy*cy+cz*cz>1e-14)out.push(a,b,c);
  };
  const land=new Int32Array(4),water=new Int32Array(4);
  const crossDry=new Int32Array(2),crossWet=new Int32Array(2);
  for(let i=0;i<surfaceCount;i+=3) {
    if(i&&i%4500===0)yield;
    const i0=index[i],i1=index[i+1],i2=index[i+2];
    const w0=confidence[i0]>=.5?1:0,w1=confidence[i1]>=.5?1:0,w2=confidence[i2]>=.5?1:0;
    const wet=w0+w1+w2;
    if(wet===0 || wet===3){surface.push(i0,i1,i2);continue;}
    let ln=0,wn=0,cn=0;
    // edge 0: i0 -> i1
    if(w0)water[wn++]=i0; else land[ln++]=i0;
    if(w0!==w1){const wv=cut(i0,i1),dv=wv+1;land[ln++]=dv;water[wn++]=wv;crossDry[cn]=dv;crossWet[cn++]=wv;}
    // edge 1: i1 -> i2
    if(w1)water[wn++]=i1; else land[ln++]=i1;
    if(w1!==w2){const wv=cut(i1,i2),dv=wv+1;land[ln++]=dv;water[wn++]=wv;crossDry[cn]=dv;crossWet[cn++]=wv;}
    // edge 2: i2 -> i0
    if(w2)water[wn++]=i2; else land[ln++]=i2;
    if(w2!==w0){const wv=cut(i2,i0),dv=wv+1;land[ln++]=dv;water[wn++]=wv;crossDry[cn]=dv;crossWet[cn++]=wv;}
    for(let j=1;j<ln-1;j++)addTri(surface,land[0],land[j],land[j+1]);
    for(let j=1;j<wn-1;j++)addTri(surface,water[0],water[j],water[j+1]);
    const a=crossDry[0],aw=crossWet[0],b=crossDry[1],bw=crossWet[1];
    addTri(banks,a,aw,b);addTri(banks,b,aw,bw);
  }
  yield;
  const skirtCount=index.length-surfaceCount;
  const surfaceIndexCount=surface.length+skirtCount;
  const totalVerts=originalCount+extraP.length/3;
  const totalIdx=surfaceIndexCount+banks.length;
  const indices=totalVerts>65535?new Uint32Array(totalIdx):new Uint16Array(totalIdx);
  for(let k=0;k<surface.length;k++)indices[k]=surface[k];
  let off=surface.length;
  for(let k=0;k<skirtCount;k++)indices[off+k]=index[surfaceCount+k];
  off+=skirtCount;
  for(let k=0;k<banks.length;k++)indices[off+k]=banks[k];
  const append=(original,extra)=>{const a=new Float32Array(original.length+extra.length);a.set(original);a.set(extra,original.length);return a;};
  return {position:append(position,extraP),normal:append(normal,extraN),uv:append(uv,extraUV),indices,surfaceIndexCount,bankIndexCount:banks.length};
}
