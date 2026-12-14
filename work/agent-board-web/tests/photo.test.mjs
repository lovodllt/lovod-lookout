import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fit, moveView, photoName } from '../src/logic/photo.ts';

const stage={width:360,height:640,imageWidth:1440,imageHeight:900};
const center={x:0,y:0};
const initial={...center,scale:fit(stage)};
test('images fit with aspect ratio intact and support actual size for small images',()=>{
  assert.equal(initial.scale,0.25);
  const tiny={...stage,imageWidth:100,imageHeight:80};
  assert.equal(fit(tiny),3.6);
  assert.equal(moveView(tiny,{...center,scale:3.6},1,center).scale,1);
});
test('pinch preserves the selected pixel, and dragging cannot lose the picture',()=>{
  const point={x:100,y:34};
  const to={x:130,y:54};
  const view=moveView(stage,initial,1,point,to);
  assert.equal((to.x-view.x)/view.scale,point.x/initial.scale);
  assert.equal((to.y-view.y)/view.scale,point.y/initial.scale);
  const far=moveView(stage,view,1,center,{x:2000,y:-2000});
  assert.deepEqual(far,{x:540,y:-130,scale:1});
  assert.deepEqual(moveView(stage,far,0.001,center),initial);
  assert.equal(moveView(stage,initial,100,center).scale,4);
});
test('image names use the original MIME type, never an arbitrary path or a changed format',()=>{
  for (const [mime,format] of [['image/jpeg','jpg'],['image/png','png'],['image/GIF','gif'],['image/webp; charset=utf-8','webp']]) {
    assert.equal(photoName(mime,123),'Lookout-123.'+format);
  }
  for (const type of ['text/html','image/svg+xml','image/png/../file','']) assert.throws(()=>photoName(type));
});
