// Test-only checker for the Sandbox mode tests: asks the kernel's sandbox policy whether an operation would be
// denied (sandbox_check, a dry evaluation: nothing is opened, looked up or sent). Never part of a product.
// Usage: sandbox-check sandboxed | mach NAME | path OPERATION PATH | op OPERATION
// Prints one line "<query> denied=<0|1>" (or "sandboxed=<0|1>").
#include <stdio.h>
#include <string.h>
#include <unistd.h>

extern int sandbox_check(pid_t pid, const char *operation, int type, ...);
#define FILTER_NONE 0
#define FILTER_PATH 1
#define FILTER_GLOBAL_NAME 2
#define NO_REPORT 0x40000000

int main(int argc, char **argv) {
  if (argc == 2 && !strcmp(argv[1], "sandboxed")) {
    printf("sandboxed=%d\n", sandbox_check(getpid(), NULL, FILTER_NONE) != 0);
    return 0;
  }
  if (argc == 3 && !strcmp(argv[1], "mach")) {
    printf("mach %s denied=%d\n", argv[2], sandbox_check(getpid(), "mach-lookup", FILTER_GLOBAL_NAME | NO_REPORT, argv[2]) != 0);
    return 0;
  }
  if (argc == 4 && !strcmp(argv[1], "path")) {
    printf("path %s %s denied=%d\n", argv[2], argv[3], sandbox_check(getpid(), argv[2], FILTER_PATH | NO_REPORT, argv[3]) != 0);
    return 0;
  }
  if (argc == 3 && !strcmp(argv[1], "op")) {
    printf("op %s denied=%d\n", argv[2], sandbox_check(getpid(), argv[2], FILTER_NONE | NO_REPORT) != 0);
    return 0;
  }
  fprintf(stderr, "usage: sandbox-check sandboxed | mach NAME | path OPERATION PATH | op OPERATION\n");
  return 2;
}
