These public test fixtures are exclusively for the loopback HTTPS relay
conformance test. `cert.pem` is a self-signed server certificate (CA:FALSE) for
`127.0.0.1`, and `key.pem` is its public test private key. The certificate
expires on December 23, 2036. Never install the certificate into a system trust
store or use these keys outside tests. The test supplies this certificate
explicitly to the child CLI and keeps certificate and hostname verification.

From this fixture directory, regenerate the files with OpenSSL.

```sh
openssl req -x509 -newkey rsa:2048 -noenc -days 3650 \
  -subj '/CN=Sealbridge loopback test relay' \
  -addext 'basicConstraints=critical,CA:FALSE' \
  -addext 'subjectAltName=IP:127.0.0.1' \
  -addext 'extendedKeyUsage=serverAuth' \
  -keyout key.pem -out cert.pem
```

Update the expiry date above after regenerating the certificate.
