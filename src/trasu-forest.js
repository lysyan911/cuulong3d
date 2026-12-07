// Original reference-led forest assets, CPU instance LOD and wildlife. Water belongs to trasu.js.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { hash, nearestPath } from './wetland-map.js';
import { GLOBALS } from './render/globals.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';

const NEAR=110,MID=650,PLANTS=125;
const MAX_CANAL_TRIANGLES=295000,MAX_AIR_TRIANGLES=1100000;
const dummy=new THREE.Object3D(),color=new THREE.Color();

function forestMaterial(texture,time) {
  const mat=new THREE.MeshLambertMaterial({map:texture,vertexColors:true,alphaTest:.30,side:THREE.DoubleSide});
  const wind=sh=>{
    sh.uniforms.uTime=time;sh.uniforms.uViewPos=GLOBALS.uViewPos;
    sh.vertexShader=sh.vertexShader.replace('#include <common>','#include <common>\nattribute float _wind; uniform float uTime; varying float vLeaf;')
      .replace('#include <begin_vertex>',`#include <begin_vertex>
        vLeaf=step(.9,_wind);
        vec4 root=instanceMatrix*vec4(0.,0.,0.,1.);
        float phase=root.x*.17+root.z*.11;
        transformed.x+=_wind*sin(uTime*.8+phase+position.y*.19)*.055;
        transformed.z+=_wind*sin(uTime*.6+phase)*.035;`);
    // Preserve the coverage of small lanceolate leaves as the atlas mip level increases.
    sh.fragmentShader=sh.fragmentShader
      .replace('#include <common>','#include <common>\nvarying float vLeaf;')
      .replace('#include <normal_fragment_begin>',`#include <normal_fragment_begin>
        if(vLeaf>.5)normal=normalize(vNormal);`)
      .replace('#include <alphatest_fragment>',`
      float leafMip=max(0.,log2(max(fwidth(vMapUv.x),fwidth(vMapUv.y))*2048.));
      diffuseColor.a=min(1.,diffuseColor.a*(1.+.45*leafMip));
      #include <alphatest_fragment>`);
  };
  mat.onBeforeCompile=sh=>{wind(sh);patchCloudShadow(sh,cloudUniforms());};
  mat.customProgramCacheKey=()=> 'trasu-sprigs-v2';
  const depth=new THREE.MeshDepthMaterial({map:texture,alphaTest:.30,side:THREE.DoubleSide,depthPacking:THREE.RGBADepthPacking});
  depth.onBeforeCompile=wind;depth.customProgramCacheKey=()=> 'trasu-sprigs-depth-v2';
  mat.userData.depthMaterial=depth;return mat;
}

export class TraSuForest {
  constructor(layer) {
    this.layer=layer;this.map=layer.map;this.treeGroup=layer.treeGroup;this.detail=layer.detail;
    this.pools=new Map();this.models=new Map();this.last=new THREE.Vector3(Infinity,0,0);this.lastDirection=new THREE.Vector3();
    this.frustum=new THREE.Frustum();this.matrix=new THREE.Matrix4();this.sphere=new THREE.Sphere();
  }
  async load(forestBuf = null, kit = null) {
    const loader=new GLTFLoader();
    const [buf,kitData]=await Promise.all([
      forestBuf || fetchBuffer('models/trasu-forest/forest.glb',4),
      kit || fetch('models/trasu-forest/kit.json').then(r=>r.json()),
    ]);
    const gltf=await queueCpuJob(()=>new Promise((res,rej)=>loader.parse(buf,'models/trasu-forest/',res,rej)),3,{heavy:true});
    this.kit=kitData;gltf.scene.traverse(o=>{if(o.isMesh)this.models.set(o.name,o.geometry);});
    const first=gltf.scene.children.find(o=>o.isMesh);this.material=forestMaterial(first.material.map,this.layer.shared.uTime);
    this.material.map.anisotropy=4;
    await queueTextureUploads([this.material.map], 3);
    for(const m of this.kit.models) {
      const far=['mid','far','bird-far'].includes(m.kind),capacity=m.kind==='near'?800:m.kind==='mid'?14000:m.kind==='far'?60000:3000;
      const mesh=new THREE.InstancedMesh(this.models.get(m.id),this.material,capacity);mesh.name=m.id;mesh.count=0;mesh.visible=false;
      mesh.setColorAt(0,color.setRGB(1,1,1));     // allocate instanceColor before warm() so USE_INSTANCING_COLOR compiles upfront
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);mesh.raycast=()=>{};
      if(far)mesh.userData.noShadow=true;
      (['near','mid','far'].includes(m.kind)?this.treeGroup:this.detail).add(mesh);
      this.pools.set(m.id,{mesh,meta:m,capacity,count:0});
    }
    this.trees=await this.map.generateTreesAsync(this.layer.mobile?15:11);this.layer.records=this.trees;
    this.treeBins=new Map();
    let binT=performance.now();
    for(let i=0;i<this.trees.length;i++) {
      if((i&4095)===4095 && performance.now()-binT>3){await new Promise(res=>setTimeout(res,0));binT=performance.now();}
      const p=this.trees[i],key=`${Math.floor(p.x/80)},${Math.floor(p.z/80)}`;if(!this.treeBins.has(key))this.treeBins.set(key,[]);this.treeBins.get(key).push(p);
    }
    await this.makeEcology();
    const perch=this.birds.filter(p=>p.id==='egret-perched' && Math.hypot(p.x+240,p.z-210)<70).sort((a,b)=>b.y-a.y)[0];
    if(perch) {
      const v=this.layer.views.trasuBirds,c=this.map.centre;
      v.target.set(c[0]+perch.x,perch.y+.45,c[1]+perch.z);
      v.pos.set(c[0]+perch.x+5,perch.y+3.5,c[1]+perch.z+7);
    }
    this.ready=true;
  }
  async makeEcology() {
    this.birds=[];this.plants=[];
    const walk=[{points:this.map.data.boardwalk,width:2.2}];
    const nearMeta=this.kit.models.filter(m=>m.kind==='near');
    let sliceT=performance.now();
    for(let i=0;i<this.trees.length;i++) {
      if((i&511)===511 && performance.now()-sliceT>3){await new Promise(res=>setTimeout(res,0));sliceT=performance.now();}
      const p=this.trees[i],colony=Math.hypot(p.x+240,p.z-210)<95;
      if(p.form && hash(i,90)<(colony?.20:.026)) {
        const perch=nearMeta[p.form].perches[i%2],c=Math.cos(p.angle),s=Math.sin(p.angle);
        const white=hash(i,91)<.78;
        this.birds.push({x:p.x+(c*perch[0]+s*perch[2])*p.scale,z:p.z+(-s*perch[0]+c*perch[2])*p.scale,
          y:this.map.level-.10+perch[1]*p.scale+.035,angle:hash(i,92)*6.28,scale:.88+hash(i,93)*.25,
          id:white?'egret-perched':hash(i,94)<.30?'cormorant-drying':'cormorant-perched',white});
      }
      // A few waders in sheltered duckweed along the channel, not the open navigation lane.
      if(p.edge>3 && p.edge<16 && hash(i,95)<.018 && this.map.sampleLocal(p.x+1,p.z)>.98 && nearestPath(p.x+1,p.z,walk).distance>2.2) this.birds.push({x:p.x+1,z:p.z,y:this.map.level+.015,
        angle:hash(i,96)*6.28,scale:.9,id:'egret-wading',white:true});
      // Aquatic edges follow the whole channel network and mapped forest edge, not two planted circles.
      if(hash(i,97)>.32)continue;
      const x=p.x+2.3,z=p.z-1.3,cover=this.map.sampleLocal(x,z,1),path=nearestPath(x,z,this.map.data.channels),edge=path.distance-path.width*.5;
      if(this.map.sampleLocal(x,z)<.98 || edge<2 || !(edge<13 || cover<.6))continue;
      for(let j=0;j<2;j++) {
        const px=x+(hash(i,j,98)-.5)*4,pz=z+(hash(i,j,99)-.5)*4;
        const nearby=nearestPath(px,pz,this.map.data.channels);
        if(this.map.sampleLocal(px,pz)<.98 || nearby.distance<nearby.width*.5+1.2 || nearestPath(px,pz,walk).distance<2.2)continue;
        const h=hash(i,j,100);this.plants.push({x:px,z:pz,y:this.map.level+.05,angle:hash(i,j,101)*6.28,scale:.8+hash(i,j,102)*.6,
          id:h<.43?'water-fern':h<.73?'water-lilies':h<.83?'lotus':'reeds'});
      }
    }
  }
  visible(p,height,radius) {
    this.sphere.center.set(this.map.centre[0]+p.x,(p.y??this.map.level)+height,this.map.centre[1]+p.z);this.sphere.radius=radius;
    return this.frustum.intersectsSphere(this.sphere);
  }
  add(id,p,scaleY=p.scale) {
    const pool=this.pools.get(id);if(!pool||pool.count===pool.capacity||this.triangles+pool.meta.triangles>this.budget)return false;
    const idx=pool.count,arr=pool.mesh.instanceMatrix.array,o=idx<<4;
    const sx=p.scale,c=Math.cos(p.angle)*sx,s=Math.sin(p.angle)*sx;
    arr[o]=c;arr[o+1]=0;arr[o+2]=-s;arr[o+3]=0;
    arr[o+4]=0;arr[o+5]=scaleY;arr[o+6]=0;arr[o+7]=0;
    arr[o+8]=s;arr[o+9]=0;arr[o+10]=c;arr[o+11]=0;
    arr[o+12]=p.x;arr[o+13]=p.y??this.map.level-.10;arr[o+14]=p.z;arr[o+15]=1;
    const t=p.tint??1,ca=pool.mesh.instanceColor.array,co=idx*3;
    ca[co]=t;ca[co+1]=t;ca[co+2]=t;
    pool.count=idx+1;this.triangles+=pool.meta.triangles;return true;
  }
  update(camera) {
    if(!this.ready)return;
    const local=this._local||(this._local=new THREE.Vector3());
    const direction=this._dir||(this._dir=new THREE.Vector3());
    local.copy(camera.position).sub(this.layer.group.position);
    camera.getWorldDirection(direction);
    const pm=camera.projectionMatrix.elements;
    const projSig=`${pm[0].toFixed(4)},${pm[5].toFixed(4)},${pm[10].toFixed(4)}`;
    if(local.distanceToSquared(this.last)<9 && direction.dot(this.lastDirection)>.9995 && projSig===this.lastProjection)return;
    this.lastProjection=projSig;
    this.last.copy(local);this.lastDirection.copy(direction);
    this.matrix.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);this.frustum.setFromProjectionMatrix(this.matrix);
    const immersive=local.y<this.map.level+80,nearRadius=this.layer.mobile?80:NEAR;
    this.budget=immersive?MAX_CANAL_TRIANGLES:MAX_AIR_TRIANGLES;this.triangles=0;
    for(const pool of this.pools.values())pool.count=0;
    const near=[],mid=[],far=[];
    // Coarse bins avoid scanning the whole wetland while paddling along a canal.
    const candidates=immersive?[]:this.trees;
    if(immersive)for(let z=Math.floor((local.z-MID-25)/80);z<=Math.floor((local.z+MID+25)/80);z++)for(let x=Math.floor((local.x-MID-25)/80);x<=Math.floor((local.x+MID+25)/80);x++){const b=this.treeBins.get(`${x},${z}`);if(b)for(let k=0;k<b.length;k++)candidates.push(b[k]);}
    const heights=[7.2,14.5,13.5,12.8,15.5,17];
    const dy=Math.max(0,local.y-this.map.level-12),dy2=dy*dy,near2=nearRadius*nearRadius,mid2=MID*MID;
    const cx0=this.map.centre[0],cz0=this.map.centre[1],lvl=this.map.level,sph=this.sphere,fr=this.frustum;
    for(let i=0;i<candidates.length;i++) {
      const p=candidates[i];
      sph.center.set(cx0+p.x,lvl+heights[p.form]*p.scale*.5,cz0+p.z);sph.radius=13*p.scale;
      if(!fr.intersectsSphere(sph))continue;
      const dx=p.x-local.x,dz=p.z-local.z,d2=dx*dx+dz*dz+dy2;
      if(d2<near2){p._d2=d2;near.push(p);}
      else if(d2<mid2){p._d2=d2;mid.push(p);}
      else if(!immersive)far.push(p);
    }
    near.sort((a,b)=>a._d2-b._d2);mid.sort((a,b)=>a._d2-b._d2);
    for(let i=0;i<near.length;i++)this.add(`tram-near-${near[i].form}`,near[i]);
    // Reserve space for local wildlife and shore plants before filling the distant trees.
    const birdMax2=(immersive?900:5000)**2;
    for(let i=0;i<this.birds.length;i++) {
      const p=this.birds[i],dx=p.x-local.x,dz=p.z-local.z,bdy=p.y-local.y,d2=dx*dx+dz*dz+bdy*bdy;
      if(d2>birdMax2)continue;
      sph.center.set(cx0+p.x,p.y+.5,cz0+p.z);sph.radius=1.5;
      if(!fr.intersectsSphere(sph))continue;
      this.add(d2<12100?p.id:p.white?'bird-far-white':'bird-far-dark',p);
    }
    if(immersive){
      const pl2=PLANTS*PLANTS;
      for(let i=0;i<this.plants.length;i++){
        const p=this.plants[i],dx=p.x-local.x,dz=p.z-local.z;
        if(dx*dx+dz*dz>=pl2)continue;
        sph.center.set(cx0+p.x,p.y+.6,cz0+p.z);sph.radius=2;
        if(fr.intersectsSphere(sph))this.add(p.id,p);
      }
    }
    for(let i=0;i<mid.length;i++){const p=mid[i];this.add(`tram-mid-${p.form===2?1:p.form===3?2:0}`,p,p.scale*heights[p.form]/14);}
    for(let i=0;i<far.length;i++){const p=far[i];this.add(`tram-far-${p.form%3}`,p,p.scale*heights[p.form]/14);}
    let calls=0;
    for(const pool of this.pools.values()) {
      const m=pool.mesh;m.count=pool.count;m.visible=pool.count>0;m.frustumCulled=false;
      if(m.visible){calls++;m.instanceMatrix.needsUpdate=true;m.instanceColor.needsUpdate=true;}
    }
    this.layer.nearMeshes=[...this.pools.values()].filter(p=>p.meta.kind==='near').map(p=>p.mesh);
    this.stats={triangles:this.triangles,calls,near:near.length,mid:mid.length,far:far.length,trees:this.trees.length,
      canopyBirds:this.birds.filter(p=>p.id!=='egret-wading').length,waders:this.birds.filter(p=>p.id==='egret-wading').length,edgePlants:this.plants.length};
  }
}
