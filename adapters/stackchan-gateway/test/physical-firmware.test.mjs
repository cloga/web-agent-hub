import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PHYSICAL_STATE } from '../scripts/firmware-physical-interaction.mjs';
import { physicalFirmwareTargets } from '../scripts/firmware-physical-wire.mjs';
import { HAL_IMU, physicalAudioProgram, writePhysicalFirmwareAnchors } from './fixtures/physical-firmware.mjs';

const compiler = process.env.CXX || 'c++';
const msvc = /^cl(?:\.exe)?$/i.test(path.basename(compiler));
const hasCompiler = spawnSync(compiler, [msvc ? '/?' : '--version']).status === 0;

function compileAndRun(dir, source) {
  const input = path.join(dir, 'physical.cpp'), binary = path.join(dir, process.platform === 'win32' ? 'physical.exe' : 'physical');
  fs.writeFileSync(input, source);
  const args = msvc ? ['/nologo', '/std:c++17', '/EHsc', 'physical.cpp'] : ['-std=c++17', input, '-o', binary];
  const build = spawnSync(compiler, args, { cwd: dir, encoding: 'utf8' });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stderr || build.stdout);
  const run = spawnSync(binary, [], { encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.signal);
}

test('firmware idle-only feedback owns neither conversation packets nor a future idle state', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-physical-wire-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writePhysicalFirmwareAnchors(dir);
  const targets = physicalFirmwareTargets((source, anchor, replacement) => {
    assert.ok(typeof anchor === 'string' ? source.includes(anchor) : anchor.test(source), String(anchor));
    return source.replace(anchor, replacement);
  }, 'TEST_PHYSICAL_WIRE');
  const patched = (name) => {
    const target = targets.find(({ file }) => file.at(-1) === name);
    return target.fn(fs.readFileSync(path.join(dir, ...target.file), 'utf8')).source;
  };
  const source = patched('application.cc');
  assert.match(source, /if \(start && GetDeviceState\(\) == kDeviceStateIdle && !physical_feedback_\) \{\s*audio_service_\.ResetDecoder\(\);\s*physical_feedback_ = true;/);
  assert.match(source, /if \(state != kDeviceStateIdle\) ClearPhysicalFeedbackLocked\(true\);/);
  assert.match(source, /OnAudioChannelClosed\(\[this, &board\]\(\) \{\s*StopPhysicalFeedback\(\);/);
  assert.match(source, /if \(start \|\| stop\) StopPhysicalFeedback\(\);/);
  assert.match(source, /if \(device_state == kDeviceStateIdle && physical_feedback_\) \{\s*audio_service_\.PushPacketToDecodeQueue\(std::move\(packet\), false\);\s*return;/);
  assert.match(source, /speaking = device_state == kDeviceStateSpeaking;/);
  if (process.platform !== 'win32' || hasCompiler) compileAndRun(dir, physicalAudioProgram(patched('application.h'), source));
});

test('compiled firmware enforces IMU safety, balanced fall visuals, stable tips and shared streak limits', {
  skip: process.platform === 'win32' && !hasCompiler ? 'runs with the host C++ compiler in Linux CI' : false,
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stackchan-physical-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  compileAndRun(dir, `#include <cassert>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <initializer_list>
#include <limits>
${HAL_IMU.slice(0, HAL_IMU.indexOf('class Hal'))}
${PHYSICAL_STATE}
int main()
{
    using E = PhysicalEvent;
    using V = FallVisual;
    PhysicalInteractionState s;
    const auto sample = [&](uint32_t t, float y, float z, bool valid = true) {
        return s.sample(t, {0, y, z, t, valid}, t == 450);
    };
    for (uint32_t t : {0u, 100u, 200u, 300u, 400u}) assert(sample(t, 0, 9.8f) == E::None);
    assert(sample(449, 0, 9.8f) == E::None);
    assert(sample(450, 0, 9.8f) == E::FallTipped && s.tipped);
    assert(!s.shake(450, false) && !s.poke(450));
    for (uint32_t t : {550u, 650u, 750u, 850u, 950u, 1050u}) {
        assert(sample(t, 7, 7) == E::None && s.tipped);
        assert(s.fall_visual == V::Dizzy && !strcmp(s.fallEmotionName(), "fall_dizzy"));
    }
    for (uint32_t t : {1150u, 1250u, 1350u, 1450u, 1550u}) assert(sample(t, 9.8f, 0) == E::None);
    assert(sample(1649, 9.8f, 0) == E::None);
    assert(sample(1650, 9.8f, 0) == E::FallRecovered && !s.tipped);
    assert(s.fall_visual == V::None && !s.fallEmotionName());

    assert(sample(1750, 0, 9.8f) == E::None);
    assert(sample(1850, 0, 9.8f) == E::None);
    for (uint32_t t : {1950u, 2050u, 2150u, 2250u}) {
        assert(s.sample(t, {0, 0, 9.8f, 1850, true}, true) == E::None);
    }
    assert(sample(2350, 0, 9.8f) == E::None);
    assert(sample(2450, 0, 0) == E::None);
    assert(sample(2550, 0, 19) == E::None);
    assert(sample(2650, std::numeric_limits<float>::quiet_NaN(), 9.8f) == E::None);
    assert(sample(2750, 0, 9.8f, false) == E::None);
    assert(sample(2850, 0, 9.8f) == E::None);
    assert(sample(2950, 0, 9.8f) == E::None);
    assert(sample(3300, 0, 9.8f) == E::None && !s.tipped);

    assert(s.poke(0));
    assert(!s.poke(50));
    s.expire(3499);
    assert(s.reaction == E::ScreenPoke);
    s.expire(3500);
    assert(s.reaction == E::None && !s.poke(4999) && s.poke(5000));
    assert(s.shake(5200, false));
    s.expire(9199);
    assert(s.reaction == E::HardShake && s.fall_visual == V::Cry);
    s.expire(9200);
    assert(s.reaction == E::None && !s.fallEmotionName() && !s.shake(11199, true) && s.shake(11200, true));

    // Exhaust all fair eight-flip histories, alternating triggers across the same streak.
    int dizzy[8] = {};
    for (int bits = 0; bits < 256; ++bits) {
        PhysicalInteractionState state;
        V previous = V::None, before = V::None;
        for (int i = 0; i < 8; ++i) {
            const bool pick = (bits & (1 << i)) != 0;
            const uint32_t t = i * 10000;
            if (i % 2 == 0) {
                assert(state.shake(t, pick));
                assert(!state.shake(t + 1, !pick));
                state.expire(t + 3999);
            } else {
                for (uint32_t dt : {0u, 225u, 450u}) {
                    assert(state.sample(t + dt, {0, 0, 9.8f, t + dt, true}, pick)
                           == (dt == 450 ? E::FallTipped : E::None));
                }
                state.expire(t + 5000);
                assert(!state.shake(t + 5000, !pick));
            }
            const V chosen = state.fall_visual;
            if (previous != V::None && previous == before) assert(chosen != previous);
            else assert(chosen == (pick ? V::Dizzy : V::Cry));
            assert(!strcmp(state.fallEmotionName(), chosen == V::Dizzy ? "fall_dizzy" : "fall_cry"));
            dizzy[i] += chosen == V::Dizzy;
            before = previous;
            previous = chosen;
            if (state.tipped) {
                for (uint32_t dt : {5100u, 5350u, 5600u}) {
                    assert(state.sample(t + dt, {0, 9.8f, 0, t + dt, true}, !pick)
                           == (dt == 5600 ? E::FallRecovered : E::None));
                }
            } else state.expire(t + 4000);
            assert(state.fall_visual == V::None && !state.fallEmotionName());
        }
    }
    for (int count : dizzy) assert(count == 128);

    PhysicalInteractionState wrap;
    const uint32_t first = UINT32_MAX - 1000;
    assert(wrap.poke(first));
    wrap.expire(first + 3500);
    assert(!wrap.poke(first + 4999) && wrap.poke(first + 5000));
}
`);
});
