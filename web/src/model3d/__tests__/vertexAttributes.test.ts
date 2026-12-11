// 属性名契约：解码器写的名字、着色器被注入后读的名字，必须是同一套
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareShader } from '../renderer/shaderPatcher'
import { ATTRIBUTE, UNITY_INPUT, attributeNameOf } from '../vertexAttributes'

test('名字：Unity 的输入名加 a_ 就是几何体的属性名', () => {
  assert.equal(attributeNameOf(UNITY_INPUT.position), ATTRIBUTE.position)
  assert.equal(attributeNameOf(UNITY_INPUT.normal), ATTRIBUTE.normal)
  assert.equal(attributeNameOf(UNITY_INPUT.tangent), ATTRIBUTE.tangent)
  assert.equal(ATTRIBUTE.position, 'a_POSITION0')
})

test('着色器补丁：把 Unity 的输入声明拆成几何体属性 + 同名变量，蒙皮的输入也一起声明', () => {
  const vs = `#version 300 es
in vec3 in_POSITION0;
in vec3 in_NORMAL0;
void main() {
    in_POSITION0.xyz += in_NORMAL0.xyz;
    return;
}
`
  const fs = `#version 300 es
layout(location = 0) out highp vec4 SV_Target0;
void main() {
    SV_Target0 = vec4(1.0);
    return;
}
`
  const prepared = prepareShader({
    shader: 'MT/Standard1st',
    blob: 0,
    vs,
    fs,
    uniforms: [],
    props: {},
  })

  assert.ok(prepared.vs.includes(`in vec3 ${ATTRIBUTE.position};`), prepared.vs)
  assert.ok(prepared.vs.includes('vec3 in_POSITION0;'), prepared.vs)
  assert.ok(prepared.vs.includes('in_POSITION0 = '), '顶点阶段要写上蒙皮后的位置')
  assert.ok(prepared.vs.includes(`in vec4 ${ATTRIBUTE.skinIndex};`), prepared.vs)
  assert.ok(prepared.vs.includes(`in vec4 ${ATTRIBUTE.skinWeight};`), prepared.vs)
  assert.ok(prepared.vs.includes(`in_NORMAL0 = `), '法线也走蒙皮')
})
