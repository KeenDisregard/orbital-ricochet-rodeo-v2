APP_NAME=precompute
BUILD_DIR=.
SRC_DIR=.

.PHONY: all build test bench clean

all: test build

build:
	go build -trimpath -ldflags="-s -w" -o $(APP_NAME).exe $(SRC_DIR)

test:
	go test ./... -v

bench:
	go test ./propagator -bench=. -benchmem

clean:
	rm -f $(APP_NAME).exe
	rm -f *.eph
