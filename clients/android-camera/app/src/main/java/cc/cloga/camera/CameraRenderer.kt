package cc.cloga.camera

import android.graphics.SurfaceTexture
import android.opengl.EGL14.*
import android.opengl.EGLConfig
import android.opengl.EGLExt
import android.opengl.EGLSurface
import android.opengl.GLES11Ext.GL_TEXTURE_EXTERNAL_OES
import android.opengl.GLES20.*
import android.opengl.Matrix
import android.os.Handler
import android.util.Size
import android.view.Surface
import java.io.Closeable
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.min

// Keep a single Camera2 target for the lifetime of a lens. Only the second EGL window follows the UI.
class CameraRenderer(private val size: Size, private val fps: Int) : Closeable {
    private val display = eglGetDisplay(EGL_DEFAULT_DISPLAY)
    private var context = EGL_NO_CONTEXT
    private lateinit var config: EGLConfig
    private var encoder = EGL_NO_SURFACE
    private var preview = EGL_NO_SURFACE
    private var previewSize = size
    private var source = size
    private var rotation = 0
    private var program = 0
    private var texture: SurfaceTexture? = null
    private val transform = FloatArray(16)
    private val model = FloatArray(16)
    private var lastNs = 0L
    private val quad = ByteBuffer.allocateDirect(32).order(ByteOrder.nativeOrder()).asFloatBuffer()
        .put(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f)).apply { rewind() }

    fun open(input: Surface, handler: Handler, onFrame: () -> Unit): Surface {
        check(eglInitialize(display, null, 0, null, 0))
        val attrs = intArrayOf(EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8,
            EGL_SURFACE_TYPE, EGL_WINDOW_BIT, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
            0x3142, 1, EGL_NONE) // EGL_RECORDABLE_ANDROID
        val configs = arrayOfNulls<EGLConfig>(1)
        check(eglChooseConfig(display, attrs, 0, configs, 0, 1, IntArray(1), 0))
        config = checkNotNull(configs[0])
        context = eglCreateContext(display, config, EGL_NO_CONTEXT, intArrayOf(EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE), 0)
        encoder = window(input)
        check(current(encoder))
        program = glCreateProgram()
        shader(GL_VERTEX_SHADER, """
            attribute vec2 a;
            uniform mat4 model, tex;
            varying vec2 uv;
            void main() {
                gl_Position = model * vec4(a, 0., 1.);
                uv = (tex * vec4(a * 0.5 + 0.5, 0., 1.)).xy;
            }
        """)
        shader(GL_FRAGMENT_SHADER, """
            #extension GL_OES_EGL_image_external : require
            precision mediump float;
            uniform samplerExternalOES camera;
            varying vec2 uv;
            void main() { gl_FragColor = texture2D(camera, uv); }
        """)
        glBindAttribLocation(program, 0, "a")
        glLinkProgram(program)
        val status = IntArray(1)
        glGetProgramiv(program, GL_LINK_STATUS, status, 0)
        check(status[0] == GL_TRUE)
        glUseProgram(program)
        glEnableVertexAttribArray(0)
        glVertexAttribPointer(0, 2, GL_FLOAT, false, 0, quad)
        val ids = IntArray(1)
        glGenTextures(1, ids, 0)
        glBindTexture(GL_TEXTURE_EXTERNAL_OES, ids[0])
        glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MIN_FILTER, GL_LINEAR)
        glTexParameteri(GL_TEXTURE_EXTERNAL_OES, GL_TEXTURE_MAG_FILTER, GL_LINEAR)
        val camera = SurfaceTexture(ids[0])
        texture = camera
        camera.setOnFrameAvailableListener({ onFrame() }, handler)
        return Surface(camera)
    }

    private fun shader(type: Int, code: String) {
        val shader = glCreateShader(type)
        glShaderSource(shader, code)
        glCompileShader(shader)
        glAttachShader(program, shader)
        glDeleteShader(shader)
    }

    private fun window(surface: Surface) =
        eglCreateWindowSurface(display, config, surface, intArrayOf(EGL_NONE), 0)

    private fun current(target: EGLSurface) = eglMakeCurrent(display, target, target, context)

    fun lens(buffer: Size, degrees: Int) {
        source = buffer
        rotation = degrees
        texture?.setDefaultBufferSize(buffer.width, buffer.height)
    }

    fun preview(surface: Surface?, dimensions: Size) {
        if (preview != EGL_NO_SURFACE) eglDestroySurface(display, preview)
        previewSize = dimensions
        preview = if (surface?.isValid == true) {
            try {
                window(surface)
            } catch (_: IllegalArgumentException) {
                // SurfaceView was destroyed while its callback was queued.
                EGL_NO_SURFACE
            }
        } else EGL_NO_SURFACE
    }

    fun render() {
        val camera = texture ?: return
        check(current(encoder))
        camera.updateTexImage()
        val ns = camera.timestamp
        if (ns - lastNs < 1_000_000_000L / fps - 2_000_000L && ns >= lastNs) return
        lastNs = ns
        camera.getTransformMatrix(transform)
        draw(size)
        EGLExt.eglPresentationTimeANDROID(display, encoder, ns)
        check(eglSwapBuffers(display, encoder))
        if (preview != EGL_NO_SURFACE) {
            val ok = current(preview) && run {
                draw(previewSize)
                eglSwapBuffers(display, preview)
            }
            check(current(encoder))
            if (!ok) preview(null, size)
        }
    }

    private fun draw(target: Size) {
        val swapped = rotation % 180 != 0
        val width = if (swapped) source.height else source.width
        val height = if (swapped) source.width else source.height
        val scale = min(target.width.toFloat() / width, target.height.toFloat() / height)
        val w = (width * scale).toInt()
        val h = (height * scale).toInt()
        glViewport((target.width - w) / 2, (target.height - h) / 2, w, h)
        glClear(GL_COLOR_BUFFER_BIT)
        Matrix.setRotateM(model, 0, -rotation.toFloat(), 0f, 0f, 1f)
        glUniformMatrix4fv(glGetUniformLocation(program, "model"), 1, false, model, 0)
        glUniformMatrix4fv(glGetUniformLocation(program, "tex"), 1, false, transform, 0)
        glDrawArrays(GL_TRIANGLE_STRIP, 0, 4)
    }

    override fun close() {
        texture?.release()
        texture = null
        eglMakeCurrent(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT)
        if (preview != EGL_NO_SURFACE) eglDestroySurface(display, preview)
        if (encoder != EGL_NO_SURFACE) eglDestroySurface(display, encoder)
        if (context != EGL_NO_CONTEXT) eglDestroyContext(display, context)
        eglReleaseThread()
        eglTerminate(display)
    }
}
