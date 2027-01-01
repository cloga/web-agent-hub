# 本地纯视觉低速闭环：上车验收

仅适用于同机、固定俯视或斜视、平整封闭的 1–2 米静态场地。由现场人员手动启动，
不由 Hub、DSH 或 Copilot 驱动，不上传画面。下列坐标都是合成示例，不是实测标定。
**未验证底盘独立失联制动、物理断电或没有现场看护时，不得落地运行。**
HTTP 成功只表示请求已响应，不是车轮停稳证明。电脑休眠、事件循环阻塞、主机断电或
无线链路失效都可能让软件无法及时停车。不得多人、多进程或 Web 同时控制同一底盘。

## 1. 先开盖、固定机位，再标定

1. 清场，隔开人员、宠物、台阶、玻璃和反光物。固定开盖的笔记本或相机，锁定视角、
   焦距、照明，确保围栏全程可见。使用 Node.js ≥22.1 和支持 `mpjpeg`、`rawvideo`
   的系统 FFmpeg。保持[相机服务](../camera-device/README.md)仅监听回环，推荐 8 fps
   （5–10 fps），使用专用 `CAMERA_STREAM_TOKEN`，不要复用 Hub 密钥。
2. 从同一画面缩放到 **320×180** 后读四个分散、不共线的地面点。像素原点左上，右、下为正；
   地面单位米，取右手坐标，正角逆时针。卷尺复测第五点和转向符号。视角、裁剪、分辨率或
   场地变化后必须重标。围栏取简单多边形，不重复首点；留足刹车、投影和标记高度误差。
3. 车头贴红、车尾贴蓝，标记对称、紧凑、各至少约 20 个像素，中心相距至少 6 cm；
   移除场内同色干扰。`robotRadius` 应包住整车和测量误差。标记丢失时背景差分可报告
   单一前景的低置信质心，但无法确认朝向，必须锁停。
4. 在仓库外建立私有输入文件。`obstacles` 为地面圆形包络（米），没有参考帧时须完整标注
   所有静态障碍，`[]` 仅限确认空场。要自动识别新增物体，在同一固定机位、无车无障碍时
   取一帧清晰背景，加入 `backgroundRgb`（按行 RGB 交错的 172800 个 0–255 整数）。
   可同时配置两者；与背景同色、过小、阴影或被遮挡的物体不能可靠检出，必须额外标注。

```json
{
  "points": [
    {"pixel":[0,179], "ground":[0,0]},
    {"pixel":[319,179], "ground":[3.19,0]},
    {"pixel":[319,0], "ground":[3.19,1.79]},
    {"pixel":[0,0], "ground":[0,1.79]}
  ],
  "safePolygon": [[0,0],[3.19,0],[3.19,1.79],[0,1.79]],
  "robotRadius": 0.15,
  "obstacles": [{"x":1.5,"y":0.9,"radius":0.10}]
}
```

在 `adapters/rover-device` 目录运行。令牌、`ROVER_BASE_URL`（私有 LAN HTTP 或回环）
和路径仅由本地受保护环境提供，不写入标定、命令行、日志或版本库。

```sh
node src/visionCli.mjs --calibrate "$PRIVATE_INPUT"
node src/visionCli.mjs --dry-run 2.35 0.90
```

默认写入 `~/.web-agent-hub/rover-vision-calibration.json`（可用 `ROVER_VISION_FILE`
指定私有路径），原子替换，POSIX 模式 `0600`；Windows 须另核对用户目录 ACL。
输入文件和参考帧同样按私密图像管理。预演不连接底盘。移动架空的车，核对输出的
`pose`、`confidence`、`sectors`、`fence`、`clearance` 和转向；无遮挡物时无限净距在 JSON
中为 `null`。黑屏、均匀遮挡、缺色、围栏边缘和近障必须拒动。任何误认都须先消除。

## 2. 先验急停和看门狗，再验绕障

1. **架空固定、车轮悬空**，先确认独立急停、底盘断联后 ≤500 ms 自动停车，现场人员
   随时可断电。设置独立强随机 `ROVER_STOP_TOKEN`，与相机令牌不同。相机端口默认
   `CAMERA_STREAM_PORT=18792`；急停端口默认 `ROVER_STOP_PORT=18793`，仅 IPv4 回环。
2. `node src/visionCli.mjs --run 2.35 0.90` 手动启动一次。第二终端执行以下请求（默认端口）。
   `202` 仅表示已受理。观察 `T:1`、车轮停止和 `estop_latched`，错误令牌应返回 `401`。
   再分别测试 Ctrl+C、SIGTERM、遮镜头、停止相机流及不再出帧。**勿靠合盖测试**，合盖
   可能使主机休眠。对低电、越界和链路故障优先用下面的仿真，不制造危险实车工况。

```sh
node -e "fetch('http://127.0.0.1:18793/stop',{method:'POST',headers:{Authorization:'Bearer '+process.env.ROVER_STOP_TOKEN}}).then(r=>console.log(r.status))"
```

3. 每步先 `T:130` 读电量（至少 15%），再以 `T:13` 行驶，默认 0.15 m/s、90 ms，
   硬上限 0.25 m/s、0.8 rad/s、350 ms。每步独立定时 `T:1`，不等待下一帧。
   首张可能是缓存，丢弃；流无采集时间戳，以本机收到分片首字节计龄，包含解码耗时。
   默认 500 ms 中预留 40 ms 发停；主机不能证明摄像头内部帧龄。故障或到点均结束本次运行，
   不自动重连或恢复。`stopConfirmed:false` 立即物理断电。确认停稳、排障、重新预演后，
   仅由现场人员再次显式 `--run` 复位，不设置自动重启。
4. **全部通过后**才允许空场短程低速走停，最后放置单个软质静态障碍。预演看清其位置，
   确认绕行侧有余地。实测全程车体净距 >0.25 m、围栏余量 >0.05 m，目标误差 ≤0.075 m
   时停稳。局部规划不能保证复杂场地可达；无路或任何异常均中止，不降低阈值重试。

## 回环复验与设计依据

`node --test test/*.test.mjs` 使用真实鉴权相机流、模拟 HTTP 底盘和二维运动积分。
有系统 FFmpeg 时确认输出 `real FFmpeg`；缺少时仅注入编解码对，输出 `injected RGB codec`，
不能替代真实编解码或上述真机验证。

- verified_at: 2027-01-01；recheck_trigger: 相机分片格式、底盘协议、标记或解码器变化。
- related_assets: `src/vision*.mjs`、`test/vision*.test.mjs`。
- 采用 [OpenCV 四点投影方程](https://github.com/opencv/opencv/blob/4.x/modules/imgproc/src/imgwarp.cpp)
  的八元求解与重投影检查、[FFmpeg multipart 长度边界](https://github.com/FFmpeg/FFmpeg/blob/master/libavformat/mpjpegdec.c)
  及 [Nav2 无效输入停机原则](https://github.com/ros-navigation/navigation2/blob/main/nav2_collision_monitor/src/collision_monitor_node.cpp)。
  本地复用现有底盘客户端；无需引入 OpenCV、ROS、在线推理或逐帧启动进程。
