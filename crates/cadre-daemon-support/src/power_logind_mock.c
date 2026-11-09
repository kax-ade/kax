/* Test-only stable sd-bus ABI fixture. No system bus, permissions or real login is used. */
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
static int failure, connections, messages, descriptor = -1, server = -1;
void mock_server_drop(void) { if (server >= 0) close(server); server = -1; }
__attribute__((destructor)) static void cleanup(void) { mock_server_drop(); }
void mock_reset(int next) { mock_server_drop(); failure = next; connections = messages = 0; }
int mock_connections(void) { return connections; }
int mock_messages(void) { return messages; }
int sd_bus_open_system(void **bus) {
  if (failure == 1) return -ENOTCONN;
  *bus = (void *)1; connections++; return 0;
}
int sd_bus_set_method_call_timeout(void *bus, uint64_t timeout) {
  if (bus != (void *)1 || timeout != 1000000) return -EINVAL;
  return failure == 2 ? -ETIMEDOUT : 0;
}
int sd_bus_is_ready(void *bus) { (void)bus; return failure == 8 ? -ENOTCONN : failure >= 9 ? 0 : 1; }
int sd_bus_process(void *bus, void **message) { (void)bus; (void)message; return failure == 9 ? -EIO : 0; }
int sd_bus_wait(void *bus, uint64_t timeout) { (void)bus; (void)timeout; return failure == 10 ? -EIO : 0; }
void *sd_bus_unref(void *bus) { if (bus == (void *)1) connections--; return 0; }
void *sd_bus_message_unref(void *message) {
  if (message == (void *)2) { messages--; if (descriptor >= 0) close(descriptor); descriptor = -1; }
  return 0;
}
int sd_bus_call_method(void *bus, const char *dest, const char *path, const char *interface,
                      const char *member, void *error, void **reply, const char *signature, ...) {
  if (failure == 3) return -EACCES;
  if (bus != (void *)1 || strcmp(dest, "org.freedesktop.login1") ||
      strcmp(path, "/org/freedesktop/login1") || strcmp(interface, "org.freedesktop.login1.Manager") ||
      strcmp(member, "Inhibit") || error || strcmp(signature, "ssss")) return -EINVAL;
  va_list args; va_start(args, signature);
  int valid = !strcmp(va_arg(args, const char *), "idle:sleep");
  valid &= !strcmp(va_arg(args, const char *), "Cadre");
  valid &= !strcmp(va_arg(args, const char *), "Cadre is executing an agent turn");
  valid &= !strcmp(va_arg(args, const char *), "block"); va_end(args);
  if (!valid) return -EINVAL;
  int ends[2]; if (pipe(ends) != 0) return -errno;
  *reply = (void *)2; messages++; server = ends[0]; descriptor = ends[1]; return 1;
}
int sd_bus_message_read(void *message, const char *signature, ...) {
  if (failure == 4) return -EBADMSG;
  if (failure == 5) return 0;
  if (message != (void *)2 || strcmp(signature, "h")) return -EINVAL;
  va_list args; va_start(args, signature);
  *va_arg(args, int *) = failure == 6 ? -1 : failure == 7 ? 1000000 : descriptor; va_end(args); return 1;
}
