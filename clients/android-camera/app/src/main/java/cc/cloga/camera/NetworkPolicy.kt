package cc.cloga.camera

object NetworkPolicy {
    fun allowed(ip: String): Boolean {
        val parts = ip.split('.')
        if (parts.size != 4) return false
        val octets = parts.map {
            val n = it.toIntOrNull() ?: return false
            if (n !in 0..255 || n.toString() != it) return false
            n
        }
        return ip == "127.0.0.1" || octets[0] == 10 ||
            (octets[0] == 172 && octets[1] in 16..31) ||
            (octets[0] == 192 && octets[1] == 168)
    }
}
